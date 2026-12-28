'use strict';

const JSZip = require('jszip');
const { pipeline } = require('node:stream/promises');

// ExcelJS tidak menyediakan grafik. Tambahkan komponen DrawingML dan
// relasinya setelah workbook selesai, tanpa mengubah nilai sel.
const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const drawing = 'http://schemas.openxmlformats.org/drawingml/2006';
// Warna seri sama dengan dashboard: INA226 biru, JK BMS oranye, INA226 EST toska.
const colors = ['257DE0','F47230','00B894','F2A600','EE7FAC','008A17'];
const INK = '1F2933';
const MUTED = '5B6673';
const RULE = 'E1E5EA';
const escape = s => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const relations = (type, targets) => xml +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  targets.map((target,k) => `<Relationship Id="rId${k+1}" Type="${rel}/${type}" Target="${target}"/>`).join('') +
  '</Relationships>';

const fill = color => `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`;
const line = color => `<c:spPr><a:ln w="9525">${fill(color)}</a:ln></c:spPr>`;
const style = (size, bold, color) => `sz="${size}" b="${bold}">${fill(color)}<a:latin typeface="Arial"/>`;

function title(text, size, bold, color) {
  return '<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="id-ID" '+style(size,bold,color)+'</a:rPr>' +
    '<a:t>'+escape(text)+'</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>';
}

function axis(id, other, position, label, { min, max, unit } = {}) {
  const bound = (tag,value) => Number.isFinite(value) ? `<c:${tag} val="${value}"/>` : '';
  return `<c:valAx><c:axId val="${id}"/><c:scaling><c:orientation val="minMax"/>${bound('max',max)}${bound('min',min)}</c:scaling>` +
    `<c:delete val="0"/><c:axPos val="${position}"/>` + (position === 'l' ? `<c:majorGridlines>${line(RULE)}</c:majorGridlines>` : '') +
    title(label,900,0,MUTED) + '<c:numFmt formatCode="General" sourceLinked="0"/>' +
    '<c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="low"/>' + line(position === 'l' ? RULE : 'B8C0C9') +
    `<c:crossAx val="${other}"/><c:crosses val="min"/><c:crossBetween val="midCat"/>${bound('majorUnit',unit)}</c:valAx>`;
}

/** series: [kolom, label, nomor warna]. Tanpa nomor, warna mengikuti urutan. */
function chart({ name, unit, sheet, series, scale }, count) {
  const range = col => `<c:numRef><c:f>'${sheet}'!$${col}$2:$${col}$${count+1}</c:f></c:numRef>`;
  const lines = series.map(([col,label,color],k) =>
    `<c:ser><c:idx val="${k}"/><c:order val="${k}"/><c:tx><c:v>${escape(label)}</c:v></c:tx>` +
    `<c:spPr><a:ln w="19050" cap="rnd">${fill(colors[color ?? k])}<a:round/></a:ln></c:spPr>` +
    '<c:marker><c:symbol val="none"/></c:marker>' +
    `<c:xVal>${range('A')}</c:xVal><c:yVal>${range(col)}</c:yVal><c:smooth val="0"/></c:ser>`).join('');
  return xml + `<c:chartSpace xmlns:c="${drawing}/chart" xmlns:a="${drawing}/main" xmlns:r="${rel}">` +
    '<c:roundedCorners val="0"/>' +
    '<c:chart>'+title(name,1100,1,INK)+'<c:autoTitleDeleted val="0"/><c:plotArea><c:layout/><c:scatterChart><c:scatterStyle val="line"/>' +
    '<c:varyColors val="0"/>'+lines+'<c:axId val="1"/><c:axId val="2"/></c:scatterChart>' +
    axis(1,2,'b','Waktu (s)')+axis(2,1,'l',unit,scale) + '</c:plotArea>' +
    // Satu seri sudah dijelaskan oleh judul grafiknya.
    (series.length > 1 ? '<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>' : '') +
    '<c:plotVisOnly val="0"/><c:dispBlanksAs val="gap"/></c:chart>' +
    `<c:spPr>${fill('FFFFFF')}<a:ln w="9525">${fill(RULE)}</a:ln></c:spPr>` +
    '<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr '+style(900,0,MUTED)+'</a:defRPr></a:pPr>' +
    '<a:endParaRPr lang="id-ID"/></a:p></c:txPr></c:chartSpace>';
}

function anchor(id) {
  const left = (id-1)%2 * 10;
  const top = 3 + Math.floor((id-1)/2) * 20;
  const at = (tag,col,row) => `<xdr:${tag}><xdr:col>${col}</xdr:col><xdr:colOff>0</xdr:colOff>` +
    `<xdr:row>${row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:${tag}>`;
  return '<xdr:twoCellAnchor>'+at('from',left,top)+at('to',left+9,top+19)+
    '<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr>'+
    `<xdr:cNvPr id="${id+1}" name="Grafik ${id}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>` +
    '<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>' +
    `<a:graphic><a:graphicData uri="${drawing}/chart"><c:chart xmlns:c="${drawing}/chart" xmlns:r="${rel}" r:id="rId${id}"/>`+
    '</a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>';
}

async function withCharts(buffer, output, { sheetId, count, charts }) {
  if (!count || !charts.length) {
    await pipeline([buffer], output);
    return;
  }
  const zip = await JSZip.loadAsync(buffer);
  const ws = 'xl/worksheets/sheet'+sheetId+'.xml';
  const sheet = await zip.file(ws).async('string');
  zip.file(ws, sheet.replace('</worksheet>', `<drawing xmlns:r="${rel}" r:id="rId1"/></worksheet>`));
  zip.file('xl/worksheets/_rels/sheet'+sheetId+'.xml.rels', relations('drawing',['../drawings/drawing1.xml']));
  const chartFiles = charts.map((_,k) => 'charts/chart'+(k+1)+'.xml');
  zip.file('xl/drawings/_rels/drawing1.xml.rels', relations('chart', chartFiles.map(f => '../'+f)));
  zip.file('xl/drawings/drawing1.xml', xml +
    `<xdr:wsDr xmlns:xdr="${drawing}/spreadsheetDrawing" xmlns:a="${drawing}/main">` +
    charts.map((_,k) => anchor(k+1)).join('')+'</xdr:wsDr>');
  charts.forEach((item,k) => zip.file('xl/'+chartFiles[k], chart(item,count)));
  const types = await zip.file('[Content_Types].xml').async('string');
  // Excel menolak seluruh workbook bila tipe konten bagian grafik keliru.
  const override = (part,type) => `<Override PartName="/xl/${part}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`;
  zip.file('[Content_Types].xml', types.replace('</Types>',
    override('drawings/drawing1.xml','drawing') + chartFiles.map(f => override(f,'drawingml.chart')).join('') + '</Types>'));
  await pipeline(zip.generateNodeStream({ type:'nodebuffer', compression:'DEFLATE', streamFiles:true }), output);
}

module.exports = { withCharts };

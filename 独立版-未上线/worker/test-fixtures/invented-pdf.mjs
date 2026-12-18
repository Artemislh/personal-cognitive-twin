export function fixturePDF(){
  const stream=content=>'<< /Length '+Buffer.byteLength(content)+' >>\nstream\n'+content+'\nendstream';
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 6 0 R >> >> /Contents 7 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << >> /Contents 8 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 6 0 R >> >> /Contents 9 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    stream('BT /F1 12 Tf 20 150 Td (First invented evidence) Tj ET'),
    stream('20 20 150 150 re S'),
    stream('BT /F1 12 Tf 20 150 Td (Third invented evidence) Tj ET')
  ];
  return assemble(objects);
}

function assemble(objects){
  let pdf='%PDF-1.4\n', offsets=[];
  for(let i=0;i<objects.length;i++){
    offsets.push(Buffer.byteLength(pdf));pdf+=(i+1)+' 0 obj\n'+objects[i]+'\nendobj\n';
  }
  const xref=Buffer.byteLength(pdf);
  pdf+='xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n'+offsets.map(x=>String(x).padStart(10,'0')+' 00000 n \n').join('');
  pdf+='trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n';
  return new Uint8Array(Buffer.from(pdf));
}

// The second page contains a normal text header, a footer and a raster-only body.
export function headerWithImage(jpeg){
  const stream=(text,options='')=>'<< '+options+' /Length '+text.length+' >>\nstream\n'+text+'\nendstream';
  const page='<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 5 0 R >> ';
  return assemble([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    page+' >> /Contents 6 0 R >>',
    page+' /XObject << /Im1 8 0 R >> >> /Contents 7 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    stream('BT /F1 16 Tf 40 400 Td (Protocol test and verification records for the current release version only.) Tj ET'),
    stream('BT /F1 18 Tf 50 750 Td (RELEASE ORBIT) Tj ET\nBT /F1 18 Tf 295 30 Td (2) Tj ET\nq 540 0 0 185 30 380 cm /Im1 Do Q'),
    stream(jpeg.toString('hex')+'>','/Type /XObject /Subtype /Image /Width 1400 /Height 480 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter [/ASCIIHexDecode /DCTDecode]')
  ]);
}

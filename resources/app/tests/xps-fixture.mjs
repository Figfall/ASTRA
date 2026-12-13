import { zipSync, strToU8 } from '../node_modules/fflate/esm/index.mjs';

const page1 = `<FixedPage xmlns="http://schemas.microsoft.com/xps/2005/06" Width="640" Height="960">
  <Path Data="M 40,40 L 600,40 600,920 40,920 z" Stroke="#FF2D374B" StrokeThickness="4" Fill="#00FFFFFF"/>
  <Glyphs OriginX="80" OriginY="160" FontRenderingEmSize="42" Fill="#FF17365D" UnicodeString="XPS 原生验收"/>
  <Glyphs OriginX="80" OriginY="250" FontRenderingEmSize="28" Fill="#FF2D374B" UnicodeString="第 1 页：文字与矢量边框"/>
  <Path Data="M 80,320 L 560,320" Stroke="#FF3465A4" StrokeThickness="3" Fill="#00FFFFFF"/>
  <Glyphs OriginX="80" OriginY="410" FontRenderingEmSize="24" Fill="#FF2D374B" UnicodeString="固定版式、OCR、翻译与阅读进度"/>
</FixedPage>`;
const page2 = `<FixedPage xmlns="http://schemas.microsoft.com/xps/2005/06" Width="640" Height="960">
  <Path Data="M0,0 L640,0 640,960 0,960 z"><Path.Fill><ImageBrush ImageSource="/Documents/1/Resources/Images/page2.png" Viewbox="0,0,640,960" Viewport="0,0,640,960" TileMode="None"/></Path.Fill></Path>
  <Glyphs OriginX="80" OriginY="880" FontRenderingEmSize="26" Fill="#FF17365D" UnicodeString="第 2 页：内嵌图片"/>
</FixedPage>`;

export function xpsFixture(imageBytes) {
  return zipSync({
    'FixedDoc.fdoc': strToU8('<FixedDocument xmlns="http://schemas.microsoft.com/xps/2005/06"/>'),
    'FixedDocSeq.fdseq': strToU8('<FixedDocumentSequence xmlns="http://schemas.microsoft.com/xps/2005/06"/>'),
    'Documents/1/Pages/1.fpage': strToU8(page1),
    'Documents/1/Pages/2.fpage': strToU8(page2),
    'Documents/1/Resources/Images/page2.png': imageBytes,
  });
}

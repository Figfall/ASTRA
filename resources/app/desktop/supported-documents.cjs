const supportedName = /\.(?:pdf|txt|epub|md|markdown|html?|xhtml|docx|mobi|azw3|fb2|odt|rtf|cbz|cbr|doc|djvu|djv|azw|prc|xps|chm|zip|rar)$/iu;
const supportedDocumentMessage = '请选择 PDF、TXT、EPUB、Markdown、HTML、DOCX、MOBI、AZW3、FB2、ODT、RTF、CBZ、CBR、DOC、DjVu、AZW、PRC、XPS、CHM、ZIP 或 RAR 书籍合集。';

function documentKind(filename) {
  return /\.(?:pdf|cbz|cbr|djvu|djv|xps)$/iu.test(filename || '') ? 'pdf' : 'text';
}

module.exports = { supportedName, supportedDocumentMessage, documentKind };

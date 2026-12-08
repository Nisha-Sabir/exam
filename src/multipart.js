'use strict';

const zlib = require('node:zlib');

/**
 * Parse a multipart/form-data payload into fields and files.
 */
function parseMultipart(bodyBuffer, contentType) {
  if (!contentType || !contentType.toLowerCase().includes('multipart/form-data')) {
    throw new Error('Expected multipart/form-data Content-Type');
  }
  const match = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!match) {
    throw new Error('Missing multipart boundary');
  }
  const boundaryStr = match[1] || match[2];
  const boundaryBuf = Buffer.from(`--${boundaryStr}`, 'latin1');

  const fields = {};
  const files = {};

  let start = bodyBuffer.indexOf(boundaryBuf);
  if (start === -1) return { fields, files };

  while (start !== -1) {
    const afterBoundary = start + boundaryBuf.length;
    // Check for closing "--"
    if (bodyBuffer.subarray(afterBoundary, afterBoundary + 2).toString('latin1') === '--') {
      break;
    }
    // Skip CRLF after boundary
    let partStart = afterBoundary;
    if (bodyBuffer[partStart] === 13 && bodyBuffer[partStart + 1] === 10) {
      partStart += 2;
    } else if (bodyBuffer[partStart] === 10) {
      partStart += 1;
    }

    const nextBoundary = bodyBuffer.indexOf(boundaryBuf, partStart);
    if (nextBoundary === -1) break;

    // Trim trailing CRLF before next boundary
    let partEnd = nextBoundary;
    if (bodyBuffer[partEnd - 2] === 13 && bodyBuffer[partEnd - 1] === 10) {
      partEnd -= 2;
    } else if (bodyBuffer[partEnd - 1] === 10) {
      partEnd -= 1;
    }

    const partBuf = bodyBuffer.subarray(partStart, partEnd);
    let headerEnd = partBuf.indexOf(Buffer.from('\r\n\r\n'));
    let sepLen = 4;
    if (headerEnd === -1) {
      headerEnd = partBuf.indexOf(Buffer.from('\n\n'));
      sepLen = 2;
    }
    if (headerEnd !== -1) {
      const headersText = partBuf.subarray(0, headerEnd).toString('utf8');
      const contentBuf = partBuf.subarray(headerEnd + sepLen);
      const dispMatch = headersText.match(/Content-Disposition:\s*form-data;([^\r\n]+)/i);
      if (dispMatch) {
        const disp = dispMatch[1];
        const nameMatch = disp.match(/\bname="([^"]+)"/i);
        const filenameMatch = disp.match(/\bfilename="([^"]*)"/i);
        const typeMatch = headersText.match(/Content-Type:\s*([^\r\n]+)/i);
        const fieldName = nameMatch ? nameMatch[1] : null;
        if (fieldName) {
          if (filenameMatch) {
            files[fieldName] = {
              fieldName,
              filename: filenameMatch[1],
              mimeType: typeMatch ? typeMatch[1].trim() : 'application/octet-stream',
              data: contentBuf,
            };
          } else {
            fields[fieldName] = contentBuf.toString('utf8');
          }
        }
      }
    }

    start = nextBoundary;
  }

  return { fields, files };
}

/**
 * Extract ZIP entries by scanning Central Directory (robust for Word-generated DOCX).
 */
function readZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) return null;
  if (buffer[0] !== 0x50 || buffer[1] !== 0x4b) return null;

  // Locate End of Central Directory (0x06054b50) from end of file
  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i -= 1) {
    if (
      buffer[i] === 0x50 &&
      buffer[i + 1] === 0x4b &&
      buffer[i + 2] === 0x05 &&
      buffer[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return null;

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  const entries = new Map();

  let offset = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (offset + 46 > buffer.length) break;
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;

    const method = buffer.readUInt16LE(offset + 10);
    const compSize = buffer.readUInt32LE(offset + 20);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);

    const name = buffer.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    offset += 46 + nameLen + extraLen + commentLen;

    entries.set(name, { method, compSize, localHeaderOffset });
  }

  return entries;
}

function readZipEntryText(buffer, entries, targetName) {
  const entry = entries.get(targetName);
  if (!entry) return null;
  const lh = entry.localHeaderOffset;
  if (lh + 30 > buffer.length || buffer.readUInt32LE(lh) !== 0x04034b50) return null;
  const lhNameLen = buffer.readUInt16LE(lh + 26);
  const lhExtraLen = buffer.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + lhNameLen + lhExtraLen;
  const slice = buffer.subarray(dataStart, dataStart + entry.compSize);
  if (entry.method === 0) return slice.toString('utf8');
  if (entry.method === 8) return zlib.inflateRawSync(slice).toString('utf8');
  return null;
}

function isValidDocxBuffer(buffer) {
  const entries = readZipEntries(buffer);
  if (!entries) return false;
  return entries.has('word/document.xml') || entries.has('[Content_Types].xml');
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/**
 * Inspect uploaded DOCX content to give the examiner a quick summary.
 */
function inspectDocxBuffer(buffer) {
  try {
    const entries = readZipEntries(buffer);
    if (!entries) return { valid: false, reason: 'Invalid ZIP/DOCX container' };
    const docXml = readZipEntryText(buffer, entries, 'word/document.xml');
    if (!docXml) {
      return {
        valid: entries.has('[Content_Types].xml'),
        fileCount: entries.size,
        paragraphs: [],
        fonts: [],
        fontSizesPt: [],
        alignments: [],
        tableCount: 0,
        imageCount: 0,
        hasPageNumberField: false,
      };
    }

    const paragraphs = [];
    const pMatches = docXml.match(/<w:p[\s>][\s\S]*?<\/w:p>/g) || [];
    for (const pXml of pMatches) {
      const texts = [];
      const tMatches = pXml.match(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g) || [];
      for (const t of tMatches) {
        const inner = t.replace(/<w:t[^>]*>/, '').replace(/<\/w:t>$/, '');
        texts.push(decodeXmlEntities(inner));
      }
      const joined = texts.join('').trim();
      if (joined) paragraphs.push(joined);
    }

    const fonts = new Set();
    const fontMatches = docXml.match(/w:(?:ascii|hAnsi|cs)="([^"]+)"/g) || [];
    for (const fm of fontMatches) {
      const m = fm.match(/="([^"]+)"/);
      if (m) fonts.add(m[1]);
    }

    const fontSizesPt = new Set();
    const szMatches = docXml.match(/<w:sz\s+w:val="(\d+)"/g) || [];
    for (const sm of szMatches) {
      const m = sm.match(/"(\d+)"/);
      if (m) fontSizesPt.add(Number(m[1]) / 2);
    }

    const alignments = new Set();
    const jcMatches = docXml.match(/<w:jc\s+w:val="([^"]+)"/g) || [];
    for (const jm of jcMatches) {
      const m = jm.match(/"([^"]+)"/);
      if (m) alignments.add(m[1]);
    }

    const tableCount = (docXml.match(/<w:tbl[\s>]/g) || []).length;
    const mediaFiles = [...entries.keys()].filter((k) => k.startsWith('word/media/'));
    const drawingCount = (docXml.match(/<w:drawing[\s>]/g) || []).length;

    let hasPageNumberField = false;
    for (const name of entries.keys()) {
      if (name === 'word/document.xml' || /^word\/(?:header|footer)\d*\.xml$/.test(name)) {
        const xml = name === 'word/document.xml' ? docXml : readZipEntryText(buffer, entries, name);
        if (xml && (/\bPAGE\b/.test(xml) || /<w:pgNum\b/.test(xml))) {
          hasPageNumberField = true;
          break;
        }
      }
    }

    return {
      valid: true,
      fileCount: entries.size,
      paragraphCount: paragraphs.length,
      paragraphs: paragraphs.slice(0, 12),
      fonts: [...fonts],
      fontSizesPt: [...fontSizesPt].sort((a, b) => a - b),
      alignments: [...alignments],
      tableCount,
      imageCount: Math.max(mediaFiles.length, drawingCount),
      hasPageNumberField,
      hasBold: /<w:b(?:\s+w:val="(?:1|true)")?\s*\/>/.test(docXml) || /<w:b\s*>/.test(docXml),
    };
  } catch (err) {
    return { valid: false, reason: err.message };
  }
}

module.exports = {
  parseMultipart,
  isValidDocxBuffer,
  inspectDocxBuffer,
};

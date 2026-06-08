/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { DocumentBlock, BlockType } from './types';
import { PDFDocument } from 'pdf-lib';

/**
 * Creates a blank Google Document with the given title.
 * Returns the documentId.
 */
export async function createDocument(title: string, accessToken: string): Promise<string> {
  const url = 'https://docs.google.com/v1/documents';
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ title }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Failed to create Google Doc: ${response.status} - ${errText}`);
  }

  const data = await response.json();
  return data.documentId;
}

/**
 * Populates a Google Document with structured text blocks and formats them.
 */
export async function populateDocument(
  documentId: string,
  blocks: DocumentBlock[],
  accessToken: string
): Promise<void> {
  const url = `https://docs.google.com/v1/documents/${documentId}:batchUpdate`;

  // Step 1: Pre-calculate indices by chaining text sequences
  let currentIdx = 1; // Google Docs index starts at 1
  const textBlocks: string[] = [];
  const stylingRequests: any[] = [];

  for (const block of blocks) {
    const rawText = block.text.trim();
    if (!rawText) continue;

    const blockText = rawText + '\n';
    const start = currentIdx;
    const end = currentIdx + blockText.length;

    textBlocks.push(blockText);

    if (block.type === 'heading_1') {
      stylingRequests.push({
        updateParagraphStyle: {
          paragraphStyle: { namedStyleType: 'HEADING_1' },
          range: { startIndex: start, endIndex: end },
          fields: 'namedStyleType',
        },
      });
    } else if (block.type === 'heading_2') {
      stylingRequests.push({
        updateParagraphStyle: {
          paragraphStyle: { namedStyleType: 'HEADING_2' },
          range: { startIndex: start, endIndex: end },
          fields: 'namedStyleType',
        },
      });
    } else if (block.type === 'heading_3') {
      stylingRequests.push({
        updateParagraphStyle: {
          paragraphStyle: { namedStyleType: 'HEADING_3' },
          range: { startIndex: start, endIndex: end },
          fields: 'namedStyleType',
        },
      });
    } else if (block.type === 'bullet_list_item') {
      stylingRequests.push({
        createParagraphBullet: {
          range: { startIndex: start, endIndex: end },
          bulletPreset: 'BULLET_DISC_CIRCLE_SQUARE',
        },
      });
    }

    currentIdx = end;
  }

  const fullText = textBlocks.join('');

  if (!fullText) {
    // If no text parsed, just put a placeholder paragraph
    await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        requests: [
          {
            insertText: {
              text: 'Document successfully created. No editable segments extracted from PDF.\n',
              location: { index: 1 },
            },
          },
        ],
      }),
    });
    return;
  }

  // To be robust and ensure correct index evaluation, we execute in two steps:
  // 1. Insert the full sequential text block
  const insertRes = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      requests: [
        {
          insertText: {
            text: fullText,
            location: { index: 1 },
          },
        },
      ],
    }),
  });

  if (!insertRes.ok) {
    const errText = await insertRes.text();
    throw new Error(`Failed to insert document content: ${errText}`);
  }

  // 2. Apply formatting style requests if there are any
  if (stylingRequests.length > 0) {
    const formatRes = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        requests: stylingRequests,
      }),
    });

    if (!formatRes.ok) {
      console.warn('Failed to style document:', await formatRes.text());
    }
  }
}

/**
 * Uploads a PDF to Google Drive directly and requests auto-conversion to a Google Doc.
 * This is incredibly robust for large/long PDFs as it runs entirely in the client browser,
 * bypassing backend payload proxy limits and leveraging Google's high-performance OCR.
 * Returns the documentId of the converted Google Doc.
 */
export async function uploadAndConvertPDF(
  pdfBase64: string,
  title: string,
  accessToken: string
): Promise<string> {
  const boundary = '314159265358979323846';
  const delimiter = `\r\n--${boundary}\r\n`;
  const closeDelimiter = `\r\n--${boundary}--`;

  // Decode Base64 to a Binary String to create a Blob
  const byteCharacters = atob(pdfBase64);
  const byteNumbers = new Array(byteCharacters.length);
  for (let i = 0; i < byteCharacters.length; i++) {
    byteNumbers[i] = byteCharacters.charCodeAt(i);
  }
  const byteArray = new Uint8Array(byteNumbers);
  const pdfBlob = new Blob([byteArray], { type: 'application/pdf' });

  // Metadata block (instructs Drive to convert to Google Docs format)
  const metadata = {
    name: title,
    mimeType: 'application/vnd.google-apps.document',
  };

  const metadataPart = 
    delimiter +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) +
    delimiter +
    'Content-Type: application/pdf\r\n\r\n';

  const endPart = closeDelimiter;

  // Combine metadata, file binary, and closing boundaries into a single standard related request
  const multipartBody = new Blob([metadataPart, pdfBlob, endPart], {
    type: `multipart/related; boundary=${boundary}`,
  });

  const response = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body: multipartBody,
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Google Drive upload & conversion failed: ${response.status} - ${errText}`);
  }

  const data = await response.json();
  // In Google Drive V3, the created file ID is stored in the 'id' field
  if (!data.id) {
    throw new Error('Google Drive API created file, but did not return a valid file ID.');
  }
  return data.id;
}

/**
 * Splits a Base64-encoded PDF into smaller Base64-encoded PDF chunks.
 */
export async function splitPDFIntoChunks(
  pdfBase64: string,
  pagesPerChunk: number = 50
): Promise<{ chunkBase64s: string[]; totalPages: number }> {
  // Convert standard Base64 to Uint8Array
  const byteCharacters = atob(pdfBase64);
  const pdfBytes = new Uint8Array(byteCharacters.length);
  for (let i = 0; i < byteCharacters.length; i++) {
    pdfBytes[i] = byteCharacters.charCodeAt(i);
  }

  // Load into PDFDocument
  const srcDoc = await PDFDocument.load(pdfBytes);
  const totalPages = srcDoc.getPageCount();
  const chunkBase64s: string[] = [];

  for (let startPage = 0; startPage < totalPages; startPage += pagesPerChunk) {
    const endPage = Math.min(startPage + pagesPerChunk, totalPages);
    
    // Create new sub PDFDocument
    const subDoc = await PDFDocument.create();
    
    // Create list of page indices to copy
    const pageIndices: number[] = [];
    for (let p = startPage; p < endPage; p++) {
      pageIndices.push(p);
    }
    
    // Copy pages
    const copiedPages = await subDoc.copyPages(srcDoc, pageIndices);
    copiedPages.forEach((page) => subDoc.addPage(page));
    
    // Save to bytes
    const subBytes = await subDoc.save();
    
    // Convert subBytes (Uint8Array) to Base64
    let binary = '';
    const len = subBytes.byteLength;
    for (let i = 0; i < len; i++) {
      binary += String.fromCharCode(subBytes[i]);
    }
    const chunkBase64 = btoa(binary);
    chunkBase64s.push(chunkBase64);
  }

  return { chunkBase64s, totalPages };
}

/**
 * Deletes a file in Google Drive. Used to clean up temporary OCR documents.
 */
export async function deleteDriveFile(fileId: string, accessToken: string): Promise<void> {
  const url = `https://www.googleapis.com/drive/v3/files/${fileId}`;
  try {
    const response = await fetch(url, {
      method: 'DELETE',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
      },
    });

    if (!response.ok) {
      console.warn(`Failed to clean up temporary Google Drive file ${fileId}: ${response.status}`);
    }
  } catch (err) {
    console.warn(`Error deleting file ${fileId} from Drive:`, err);
  }
}

/**
 * Fetches content of a Google Document as HTML.
 * Uses our local Express proxy endpoint to avoid CORS issues in the browser sandbox.
 */
export async function fetchDocumentHtml(documentId: string, accessToken: string): Promise<string> {
  const url = `/api/proxy-docs/${documentId}`;
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
    },
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch temporary document content: ${response.status}`);
  }

  const htmlText = await response.text();
  const parser = new DOMParser();
  const doc = parser.parseFromString(htmlText, 'text/html');
  return doc.body?.innerHTML || '';
}

/**
 * Uploads an HTML string to Google Drive and auto-converts it to a Google Doc.
 * This completely avoids using the Google Docs API and instead utilizes the Drive API,
 * which operates under the drive.file scope.
 */
export async function uploadAndConvertHTML(
  htmlContent: string,
  title: string,
  accessToken: string
): Promise<string> {
  const boundary = '314159265358979323846';
  const delimiter = `\r\n--${boundary}\r\n`;
  const closeDelimiter = `\r\n--${boundary}--`;

  const htmlBlob = new Blob([htmlContent], { type: 'text/html; charset=utf-8' });

  const metadata = {
    name: title,
    mimeType: 'application/vnd.google-apps.document',
  };

  const metadataPart = 
    delimiter +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) +
    delimiter +
    'Content-Type: text/html; charset=utf-8\r\n\r\n';

  const endPart = closeDelimiter;

  const multipartBody = new Blob([metadataPart, htmlBlob, endPart], {
    type: `multipart/related; boundary=${boundary}`,
  });

  const response = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body: multipartBody,
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Google Drive HTML conversion failed: ${response.status} - ${errText}`);
  }

  const data = await response.json();
  if (!data.id) {
    throw new Error('Google Drive API created HTML file, but did not return a valid file ID.');
  }
  return data.id;
}

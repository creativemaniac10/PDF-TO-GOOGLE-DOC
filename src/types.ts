/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export type BlockType = 'heading_1' | 'heading_2' | 'heading_3' | 'paragraph' | 'bullet_list_item';

export interface DocumentBlock {
  type: BlockType;
  text: string;
}

export interface ParsedPDFDocument {
  title: string;
  blocks: DocumentBlock[];
}

export interface ConversionSession {
  id: string;
  documentId: string;
  title: string;
  sourceFileName: string;
  timestamp: string;
  documentUrl: string;
}

export type ProcessingStage = 'idle' | 'uploading' | 'parsing' | 'creating_doc' | 'populating_doc' | 'completed' | 'failed';

export interface ProgressState {
  stage: ProcessingStage;
  percent: number;
  message: string;
  error?: string;
}

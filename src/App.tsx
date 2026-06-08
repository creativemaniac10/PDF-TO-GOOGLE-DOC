/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { 
  FileText, 
  Upload, 
  ArrowRight, 
  LogOut, 
  Sparkles, 
  CheckCircle2, 
  AlertCircle, 
  ExternalLink, 
  Trash2, 
  Calendar,
  Layers,
  Search,
  BookOpen
} from 'lucide-react';
import { User } from 'firebase/auth';
import { initAuth, googleSignIn, getAccessToken, logout, setAccessToken } from './firebase-auth';
import { uploadAndConvertPDF, splitPDFIntoChunks, deleteDriveFile, fetchDocumentHtml, uploadAndConvertHTML } from './workspace-api';
import { ConversionSession, ProgressState, DocumentBlock } from './types';

export default function App() {
  // Authentication states
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [needsAuth, setNeedsAuth] = useState<boolean>(true);
  const [isLoggingIn, setIsLoggingIn] = useState<boolean>(false);

  // Conversion engine mode ('drive' for direct high-capacity, 'gemini' for AI-restructuring)
  const [conversionEngine, setConversionEngine] = useState<'drive' | 'gemini'>('drive');

  // Conversion experience states
  const [dragActive, setDragActive] = useState<boolean>(false);
  const [progress, setProgress] = useState<ProgressState>({
    stage: 'idle',
    percent: 0,
    message: ''
  });

  // Result displays
  const [currentDocUrl, setCurrentDocUrl] = useState<string | null>(null);
  const [currentDocTitle, setCurrentDocTitle] = useState<string | null>(null);

  // Storage / History tracking
  const [history, setHistory] = useState<ConversionSession[]>([]);
  const [searchQuery, setSearchQuery] = useState<string>('');

  const fileInputRef = useRef<HTMLInputElement>(null);

  // Initialize and check Google sign-in session
  useEffect(() => {
    const unsubscribe = initAuth(
      (firebaseUser, accessToken) => {
        setUser(firebaseUser);
        setToken(accessToken);
        setNeedsAuth(false);
      },
      () => {
        setUser(null);
        setToken(null);
        setNeedsAuth(true);
      }
    );

    // Initial History lookup
    const saved = localStorage.getItem('pdf_doc_history');
    if (saved) {
      try {
        setHistory(JSON.parse(saved));
      } catch (err) {
        console.error('Failed to restore history', err);
      }
    }

    return () => unsubscribe();
  }, []);

  const handleLogin = async () => {
    setIsLoggingIn(true);
    try {
      const result = await googleSignIn();
      if (result) {
        setToken(result.accessToken);
        setUser(result.user);
        setNeedsAuth(false);
      }
    } catch (err) {
      console.error('Google authorization error', err);
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleLogout = async () => {
    if (window.confirm('Are you sure you want to sign out? Your access token cache will be cleared.')) {
      await logout();
      setUser(null);
      setToken(null);
      setNeedsAuth(true);
      setCurrentDocUrl(null);
    }
  };

  const handleDrag = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "dragenter" || e.type === "dragover") {
      setDragActive(true);
    } else if (e.type === "dragleave") {
      setDragActive(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);

    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      processFile(e.dataTransfer.files[0]);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      processFile(e.target.files[0]);
    }
  };

  const onDragContainerClick = () => {
    if (fileInputRef.current) {
      fileInputRef.current.click();
    }
  };

  const processFile = (file: File) => {
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      setProgress({
        stage: 'failed',
        percent: 0,
        message: 'Invalid file format.',
        error: 'Only PDF documents are supported for conversion. Please select a valid .pdf file.'
      });
      return;
    }

    // Limit is 30MB for Google Drive Engine (runs client-side), and 6MB for Gemini AI Engine (server-side)
    const limitMB = conversionEngine === 'drive' ? 30 : 6;
    if (file.size > limitMB * 1024 * 1024) {
      setProgress({
        stage: 'failed',
        percent: 0,
        message: 'File too large.',
        error: conversionEngine === 'drive'
          ? `To optimize sandboxed memory rendering, PDF files are capped at ${limitMB}MB. Please optimize or split your file if it exceeds this size.`
          : `To prevent network timeouts in our sandboxed server and conform with Gemini inline API limits, PDF files are capped at 6MB for the AI engine. Please compress your file or switch to the Google Drive direct engine (which supports up to 30MB).`
      });
      return;
    }

    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onload = () => {
      const result = reader.result as string;
      const base64Data = result.split(',')[1];
      startConversion(base64Data, file.name);
    };
    reader.onerror = () => {
      setProgress({
        stage: 'failed',
        percent: 0,
        message: 'Error reading file.',
        error: 'Local filesystem was unable to read the specified file.'
      });
    };
  };

  const startConversion = async (pdfBase64: string, name: string) => {
    setCurrentDocUrl(null);

    // 1. Fetch or validate access token representing OAuth
    let accessToken = token;
    if (!accessToken) {
      accessToken = await getAccessToken();
    }
    if (!accessToken) {
      setProgress({
        stage: 'failed',
        percent: 0,
        message: 'Authorization cache missing.',
        error: 'Active Google OAuth token is absent or has expired. Please authorize your Google Doc account first.'
      });
      return;
    }

    if (conversionEngine === 'drive') {
      try {
        setProgress({
          stage: 'uploading',
          percent: 5,
          message: 'Analyzing pages and preparing document layouts...'
        });

        // 1. Split PDF into chunks of 50 pages to bypass Google Drive's built-in single conversion page limit
        const { chunkBase64s, totalPages } = await splitPDFIntoChunks(pdfBase64, 50);
        const title = name.replace(/\.pdf$/i, '') + ' (Converted Doc)';

        let documentId = '';

        if (chunkBase64s.length === 1) {
          // Normal flow for short documents
          setProgress({
            stage: 'uploading',
            percent: 30,
            message: `Uploading PDF (${totalPages} pages) to Google Drive secure channel...`
          });

          setProgress({
            stage: 'creating_doc',
            percent: 60,
            message: `Converting "${title}" via cloud OCR high-speed channel...`
          });

          documentId = await uploadAndConvertPDF(pdfBase64, title, accessToken);
        } else {
          // High-capacity multi-chunk processing for long documents (e.g. 130+ pages)
          setProgress({
            stage: 'uploading',
            percent: 15,
            message: `Long document detected (${totalPages} pages). Renting multi-page chunking engine (${chunkBase64s.length} parts)...`
          });

          const tempDocIds: string[] = [];

          for (let i = 0; i < chunkBase64s.length; i++) {
            const startPage = i * 50 + 1;
            const endPage = Math.min((i + 1) * 50, totalPages);
            
            setProgress({
              stage: 'uploading',
              percent: Math.round(15 + (i / chunkBase64s.length) * 45),
              message: `Converting pages ${startPage} - ${endPage} (part ${i + 1}/${chunkBase64s.length})...`
            });

            const tempId = await uploadAndConvertPDF(
              chunkBase64s[i],
              `temp_chunk_${i}_${title}`,
              accessToken
            );
            tempDocIds.push(tempId);
          }

          setProgress({
            stage: 'parsing',
            percent: 65,
            message: 'Parsing and merging individual page components in real-time...'
          });

          // Fetch html from each converted temporary document
          const htmlChunks: string[] = [];
          for (let i = 0; i < tempDocIds.length; i++) {
            setProgress({
              stage: 'parsing',
              percent: Math.round(65 + (i / tempDocIds.length) * 15),
              message: `Downloading converted paragraph structures for part ${i + 1}/${tempDocIds.length}...`
            });
            const chunkHtml = await fetchDocumentHtml(tempDocIds[i], accessToken);
            htmlChunks.push(chunkHtml);
          }

          setProgress({
            stage: 'creating_doc',
            percent: 80,
            message: `Assembling your unified document: "${title}"...`
          });

          // Join HTML chunks into a single unified HTML document
          const unifiedHtml = `
            <!DOCTYPE html>
            <html>
              <head>
                <meta charset="utf-8">
                <style>
                  body { font-family: sans-serif; line-height: 1.5; }
                  p { margin-bottom: 1em; }
                  h1, h2, h3 { margin-top: 1.5em; margin-bottom: 0.5em; font-weight: bold; }
                </style>
              </head>
              <body>
                ${htmlChunks.join('\n')}
              </body>
            </html>
          `;

          setProgress({
            stage: 'populating_doc',
            percent: 90,
            message: `Writing structured segments into unified Google Doc (${totalPages} pages)...`
          });

          // Create the single final blank document directly from unified HTML conversion!
          documentId = await uploadAndConvertHTML(unifiedHtml, title, accessToken);

          setProgress({
            stage: 'populating_doc',
            percent: 95,
            message: 'Cleaning up temporary workspace files...'
          });

          // Safely delete temporary chunk documents
          for (const tempId of tempDocIds) {
            await deleteDriveFile(tempId, accessToken);
          }
        }

        const documentUrl = `https://docs.google.com/document/d/${documentId}/edit`;

        setProgress({
          stage: 'completed',
          percent: 100,
          message: `Converted successfully! Converted all ${totalPages} pages into a unified Google Doc.`
        });

        setCurrentDocUrl(documentUrl);
        setCurrentDocTitle(title);

        // Keep local history
        const newSession: ConversionSession = {
          id: Date.now().toString(),
          documentId,
          title,
          sourceFileName: name,
          timestamp: new Date().toLocaleDateString(undefined, {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
          }),
          documentUrl
        };

        const updatedHistory = [newSession, ...history];
        setHistory(updatedHistory);
        localStorage.setItem('pdf_doc_history', JSON.stringify(updatedHistory));

      } catch (err: any) {
        console.error('Drive OCR chain error', err);
        setProgress({
          stage: 'failed',
          percent: 100,
          message: 'Conversion failed.',
          error: err.message || 'An error occurred during direct Google Drive conversion.'
        });
      }
    } else {
      // Gemini Mode
      setProgress({
        stage: 'uploading',
        percent: 15,
        message: 'Reading and uploading PDF to transcription server...'
      });

      try {
        // 1. Invoke Backend API - Process Document using server-side Gemini 3.5 Flash
        const response = await fetch('/api/convert-pdf', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ pdfBase64, fileName: name })
        });

        if (!response.ok) {
          const errPayload = await response.json().catch(() => ({ error: 'Unknown response status' }));
          throw new Error(errPayload.error || 'Server transcription engine encountered an issue.');
        }

        const transcription = await response.json();

        setProgress({
          stage: 'parsing',
          percent: 50,
          message: 'Gemini AI successfully extracted document structures. Structuring content blocks...'
        });

        // Brief layout pause for visual tracking
        await new Promise((r) => setTimeout(r, 600));

        const blocks: DocumentBlock[] = transcription.blocks || [];
        const title = transcription.title || name.replace('.pdf', '') + ' Doc';

        setProgress({
          stage: 'creating_doc',
          percent: 70,
          message: `Initializing Google Document: "${title}"...`
        });

        // Convert parsed blocks into a clean HTML layout structure
        const htmlContentList = blocks.map(b => {
          const textEscaped = b.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          if (b.type === 'heading_1') return `<h1>${textEscaped}</h1>`;
          if (b.type === 'heading_2') return `<h2>${textEscaped}</h2>`;
          if (b.type === 'heading_3') return `<h3>${textEscaped}</h3>`;
          if (b.type === 'bullet_list_item') return `<li>${textEscaped}</li>`;
          return `<p>${textEscaped}</p>`;
        });

        const unifiedHtml = `
          <!DOCTYPE html>
          <html>
            <head>
              <meta charset="utf-8">
              <style>
                body { font-family: sans-serif; line-height: 1.5; }
                p { margin-bottom: 1em; }
                h1, h2, h3 { margin-top: 1.5em; margin-bottom: 0.5em; font-weight: bold; }
              </style>
            </head>
            <body>
              ${htmlContentList.join('\n')}
            </body>
          </html>
        `;

        setProgress({
          stage: 'populating_doc',
          percent: 85,
          message: 'Converting text blocks and formatting layout elements...'
        });

        // Create and populate Doc in one standard upload converting operation
        const documentId = await uploadAndConvertHTML(unifiedHtml, title, accessToken);

        const documentUrl = `https://docs.google.com/document/d/${documentId}/edit`;

        // 5. Complete Conversion successfully
        setProgress({
          stage: 'completed',
          percent: 100,
          message: 'Converted successfully! Your document is ready for real-time collaborative editing.'
        });

        setCurrentDocUrl(documentUrl);
        setCurrentDocTitle(title);

        // Save to local persistence list
        const newSession: ConversionSession = {
          id: Date.now().toString(),
          documentId,
          title,
          sourceFileName: name,
          timestamp: new Date().toLocaleDateString(undefined, {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
          }),
          documentUrl
        };

        const updatedHistory = [newSession, ...history];
        setHistory(updatedHistory);
        localStorage.setItem('pdf_doc_history', JSON.stringify(updatedHistory));

      } catch (err: any) {
        console.error('Conversion chain error', err);
        let errorMsg = err.message || 'An error occurred during Doc conversion.';
        if (errorMsg.includes('Failed to fetch') || errorMsg.includes('fetch')) {
          errorMsg = 'Failed to connect to the backend server. Since long PDF conversion transmits a large file data payload, this usually indicates the sandboxed preview backend is restoring or the 10MB API inline threshold was exceeded. Please try compressing your PDF under 6MB and uploading again.';
        }
        setProgress({
          stage: 'failed',
          percent: 100,
          message: 'Conversion failed.',
          error: errorMsg
        });
      }
    }
  };

  const removeHistoryItem = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (window.confirm('Remove this conversion item from your list? (Does not delete the Google Doc)')) {
      const updated = history.filter(item => item.id !== id);
      setHistory(updated);
      localStorage.setItem('pdf_doc_history', JSON.stringify(updated));
    }
  };

  const filteredHistory = history.filter(item => 
    item.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
    item.sourceFileName.toLowerCase().includes(searchQuery.toLowerCase())
  );

  return (
    <div className="min-h-screen bg-[#f8fafc] text-[#1e293b] font-sans antialiased">
      {/* Dynamic Header */}
      <nav className="border-b border-[#e2e8f0] bg-white px-6 py-4 sticky top-0 z-40 backdrop-blur-md bg-white/95">
        <div className="max-w-7xl mx-auto flex justify-between items-center">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-blue-600 rounded-xl flex items-center justify-center text-white shadow-sm shadow-blue-200">
              <FileText className="w-6 h-6" />
            </div>
            <div>
              <span className="font-bold text-lg tracking-tight text-[#0f172a]">PDF to Doc</span>
              <div className="text-xs text-[#64748b] flex items-center gap-1">
                <span>Standard Workspace Adapter</span>
                <span className="w-1 h-1 rounded-full bg-emerald-500"></span>
                <span className="text-emerald-600 font-medium">Ready</span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <a 
              href={window.location.href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold py-2 px-3.5 rounded-lg transition-all flex items-center gap-1.5 shadow-sm border border-slate-200/50"
              title="Open app in a top level tab to avoid iframe popup blocking"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Open in New Tab</span>
            </a>

            {!needsAuth && user && (
              <div className="flex items-center gap-4 bg-[#f1f5f9] px-4 py-2 rounded-xl">
                <img 
                  src={user.photoURL || `https://api.dicebear.com/7.x/initials/svg?seed=${user.displayName}`} 
                  alt="user avatar" 
                  className="w-7 h-7 rounded-full border border-white"
                  referrerPolicy="no-referrer"
                />
                <div className="hidden sm:block text-left">
                  <p className="text-xs font-semibold text-[#334155] leading-none">{user.displayName}</p>
                  <p className="text-[10px] text-[#64748b] mt-0.5">{user.email}</p>
                </div>
                <button 
                  id="sign-out"
                  onClick={handleLogout}
                  className="p-1 px-2 hover:bg-white text-[#d97706] hover:text-red-600 rounded-lg text-xs font-medium transition-all flex items-center gap-1.5"
                  title="Disconnect from Google API"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span className="hidden md:inline">Sign Out</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </nav>

      {/* Hero Welcome banner */}
      <header className="max-w-4xl mx-auto px-6 pt-10 pb-4 text-center">
        <h1 className="text-4xl font-extrabold text-[#0f172a] tracking-tight">
          Long PDF To Google Doc Converter
        </h1>
        <p className="text-[#64748b] mt-2 text-md leading-relaxed max-w-xl mx-auto">
          Upload any multisection PDF file. Our server leverages Gemini AI to accurately parse elements and layout layout structures directly into an editable Google Doc.
        </p>
      </header>

      {/* Main Workspace content */}
      <main className="max-w-4xl mx-auto px-6 pb-20">
        <div className="grid grid-cols-1 gap-8">
          
          {/* AUTHENTICATION PROMPT */}
          {needsAuth ? (
            <div className="bg-white rounded-2xl border border-slate-200/80 p-8 shadow-sm text-center max-w-lg mx-auto w-full my-8">
              <div className="w-16 h-16 bg-blue-50 text-blue-600 rounded-full flex items-center justify-center mx-auto mb-5">
                <FileText className="w-8 h-8" />
              </div>
              <h2 className="text-xl font-bold text-slate-900">Authorize Workspace Integration</h2>
              <p className="text-[#64748b] text-sm mt-2 mb-6 leading-relaxed">
                To create documents inside your Drive storage, please sign in with Google. The application will write data strictly with your explicit permission.
              </p>

              <button 
                id="gst-login"
                onClick={handleLogin}
                className="w-full flex items-center justify-center gap-3 bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 font-semibold py-3 px-4 rounded-xl shadow-sm transition-all text-sm active:scale-[0.98] mb-5"
                disabled={isLoggingIn}
              >
                <svg version="1.1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" className="w-5 h-5">
                  <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"></path>
                  <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"></path>
                  <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"></path>
                  <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"></path>
                  <path fill="none" d="M0 0h48v48H0z"></path>
                </svg>
                <span>{isLoggingIn ? 'Connecting API...' : 'Authorize Google Account'}</span>
              </button>

              <div className="bg-amber-50/80 border border-amber-200 rounded-xl p-4 text-left">
                <p className="text-xs font-bold text-amber-800 flex items-center gap-1.5 mb-1">
                  <AlertCircle className="w-4 h-4 text-amber-600" />
                  <span>Trouble authorizing or Popup Closed?</span>
                </p>
                <p className="text-[11px] text-amber-700 leading-relaxed">
                  The AI Studio preview runs inside a sandboxed <strong className="text-amber-950">iframe</strong>. This can cause browsers to block authentication popups with the error <code className="bg-amber-100/50 px-1 font-mono text-[10px] rounded text-amber-900">auth/popup-closed-by-user</code>.
                </p>
                <ol className="list-decimal list-inside text-[11px] text-amber-700 leading-relaxed mt-1.5 space-y-1">
                  <li>Click <strong className="text-amber-950">"Open in New Tab"</strong> in the top-right header to bypass iframe blocks.</li>
                  <li>Ensure your browser's <strong className="text-amber-950">popup blocker</strong> is disabled for this domain.</li>
                  <li>Enable third-party cookies or temporarily turn off Shields/Privacy blockers (e.g. in Brave or Safari).</li>
                </ol>
              </div>
            </div>
          ) : (
            
            /* CONVERSION WORKSPACE AREA */
            <div className="bg-white rounded-2xl border border-slate-200/80 p-6 md:p-8 shadow-sm">
              <h2 className="text-xl font-bold text-slate-800 mb-4 flex items-center gap-2">
                <Layers className="w-5 h-5 text-blue-600" />
                <span>Document Workspace</span>
              </h2>

              <div className="grid grid-cols-1 gap-6">
                {/* CONVERSION ENGINE SELECTOR */}
                {(progress.stage === 'idle' || progress.stage === 'completed' || progress.stage === 'failed') && (
                  <div className="bg-slate-50 border border-slate-200/60 p-4 rounded-xl">
                    <label className="block text-xs font-bold text-slate-500 uppercase tracking-wider mb-2.5">
                      Select Conversion Engine
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <button
                        type="button"
                        onClick={() => setConversionEngine('drive')}
                        className={`flex flex-col text-left p-3.5 rounded-xl border transition-all cursor-pointer ${
                          conversionEngine === 'drive'
                            ? 'bg-white border-blue-500 shadow-sm ring-1 ring-blue-500/20'
                            : 'bg-white/55 border-slate-200 hover:border-slate-300 hover:bg-white'
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <div className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center ${
                            conversionEngine === 'drive' ? 'border-blue-500 bg-blue-500' : 'border-slate-300'
                          }`}>
                            {conversionEngine === 'drive' && <div className="w-1.5 h-1.5 bg-white rounded-full" />}
                          </div>
                          <span className="font-bold text-sm text-slate-800">Direct Google Drive OCR</span>
                        </div>
                        <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
                          Recommended for <strong className="text-slate-700">longer or larger files</strong> (up to 30MB). High-fidelity OCR conversion runs directly in your browser, completely bypassing network timeouts and proxy limits.
                        </p>
                      </button>

                      <button
                        type="button"
                        onClick={() => setConversionEngine('gemini')}
                        className={`flex flex-col text-left p-3.5 rounded-xl border transition-all cursor-pointer ${
                          conversionEngine === 'gemini'
                            ? 'bg-white border-blue-500 shadow-sm ring-1 ring-blue-500/20'
                            : 'bg-white/55 border-slate-200 hover:border-slate-300 hover:bg-white'
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <div className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center ${
                            conversionEngine === 'gemini' ? 'border-blue-500 bg-blue-500' : 'border-slate-300'
                          }`}>
                            {conversionEngine === 'gemini' && <div className="w-1.5 h-1.5 bg-white rounded-full" />}
                          </div>
                          <span className="font-bold text-sm text-slate-800 flex items-center gap-1.5">
                            <span>Gemini LLM Parser</span>
                            <span className="bg-amber-100 text-amber-800 text-[9px] font-semibold px-1 rounded">AI</span>
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
                          Recommended for <strong className="text-slate-700">structured reports</strong> (under 6MB). Uses Gemini 3.5 Flash to automatically detect header hierarchies and re-structure into styled layouts.
                        </p>
                      </button>
                    </div>
                  </div>
                )}

                {/* UPLOAD / DROP AREA */}
                {progress.stage === 'idle' || progress.stage === 'failed' || progress.stage === 'completed' ? (
                  <div 
                    onClick={onDragContainerClick}
                    onDragEnter={handleDrag}
                    onDragOver={handleDrag}
                    onDragLeave={handleDrag}
                    onDrop={handleDrop}
                    className={`relative border-2 border-dashed rounded-xl p-8 md:p-12 text-center cursor-pointer transition-all ${
                      dragActive 
                        ? 'border-blue-500 bg-blue-50/50 scale-[1.01]' 
                        : 'border-slate-200 hover:border-blue-400 bg-slate-50/20 hover:bg-slate-50/50'
                    }`}
                  >
                    <input 
                      type="file" 
                      ref={fileInputRef}
                      onChange={handleFileChange}
                      accept="application/pdf"
                      className="hidden" 
                    />
                    
                    <div className="w-14 h-14 bg-blue-50 text-blue-600 rounded-full flex items-center justify-center mx-auto mb-4 shadow-sm">
                      <Upload className="w-6 h-6 animate-bounce" />
                    </div>
                    
                    <p className="font-semibold text-slate-700 text-base">
                      Drag and drop your PDF here, or <span className="text-blue-600 hover:underline">browse files</span>
                    </p>
                    <p className="text-xs text-[#64748b] mt-1.5">
                      Supports standard PDF files up to {conversionEngine === 'drive' ? '30MB' : '6MB'}
                    </p>
                  </div>
                ) : null}

                {/* PROGRESS MONITOR SECTION */}
                {progress.stage !== 'idle' && (
                  <div className="bg-slate-50/80 border border-slate-100 rounded-xl p-5">
                    <div className="flex justify-between items-center mb-3">
                      <div className="flex items-center gap-2">
                        {progress.stage === 'completed' && <CheckCircle2 className="w-5 h-5 text-emerald-500" />}
                        {progress.stage === 'failed' && <AlertCircle className="w-5 h-5 text-red-500" />}
                        {progress.stage !== 'completed' && progress.stage !== 'failed' && (
                          <div className="animate-spin rounded-full h-4 w-4 border-2 border-blue-600 border-t-transparent" />
                        )}
                        <span className="font-semibold text-sm text-slate-800">
                          {progress.stage === 'uploading' && 'Parsing PDF Contents'}
                          {progress.stage === 'parsing' && 'AI Layout Extraction'}
                          {progress.stage === 'creating_doc' && 'Initializing Google Document'}
                          {progress.stage === 'populating_doc' && 'Populating Google Doc'}
                          {progress.stage === 'completed' && 'Conversion Ready'}
                          {progress.stage === 'failed' && 'Process Terminated'}
                        </span>
                      </div>
                      <span className="text-xs font-mono font-semibold text-slate-500 bg-white px-2 py-0.5 rounded border border-slate-100">
                        {progress.percent}%
                      </span>
                    </div>

                    {/* Progress Bar */}
                    <div className="w-full bg-slate-200 h-2 rounded-full overflow-hidden">
                      <motion.div 
                        className={`h-full ${
                          progress.stage === 'failed' ? 'bg-red-500' : progress.stage === 'completed' ? 'bg-emerald-500' : 'bg-blue-600'
                        }`}
                        initial={{ width: 0 }}
                        animate={{ width: `${progress.percent}%` }}
                        transition={{ duration: 0.4 }}
                      />
                    </div>

                    <p className="text-xs text-[#64748b] mt-3 flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                      <span>{progress.message}</span>
                    </p>

                    {/* Error Display */}
                    {progress.stage === 'failed' && progress.error && (
                      <div className="mt-4 p-3.5 bg-red-50 border border-red-100 rounded-lg flex items-start gap-2.5">
                        <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                        <div>
                          <p className="text-xs font-semibold text-red-800">Error Context</p>
                          <p className="text-xs text-red-600 mt-0.5">{progress.error}</p>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* SUCCESS CONVERSION CARD */}
                {progress.stage === 'completed' && currentDocUrl && (
                  <motion.div 
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="border border-emerald-200 bg-[#f0fdf4] rounded-xl p-5"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                      <div className="flex items-start gap-3">
                        <div className="p-2.5 bg-emerald-100 text-emerald-600 rounded-lg">
                          <FileText className="w-6 h-6" />
                        </div>
                        <div>
                          <h4 className="font-bold text-slate-800">{currentDocTitle || "Unnamed Document"}</h4>
                          <p className="text-xs text-slate-500 mt-1">
                            Your editable Google Doc is ready inside your Google Drive.
                          </p>
                        </div>
                      </div>
                      <a 
                        href={currentDocUrl}
                        target="_blank" 
                        rel="referrer"
                        className="bg-emerald-600 hover:bg-emerald-700 text-white font-semibold py-2.5 px-4 rounded-xl shadow-sm hover:shadow text-sm flex items-center justify-center gap-2 transition-all"
                      >
                        <span>Open Document</span>
                        <ExternalLink className="w-4 h-4" />
                      </a>
                    </div>
                  </motion.div>
                )}
              </div>
            </div>
          )}

          {/* HISTORIC CONVERSIONS */}
          {!needsAuth && (
            <div className="bg-white rounded-2xl border border-slate-200/80 p-6 shadow-sm">
              <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-6">
                <div>
                  <h3 className="text-lg font-bold text-slate-800">Conversion History</h3>
                  <p className="text-xs text-slate-400 mt-0.5">Track your past processed documents</p>
                </div>

                <div className="relative w-full sm:w-64">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">
                    <Search className="w-4 h-4" />
                  </span>
                  <input 
                    type="text" 
                    placeholder="Search past conversions..." 
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="w-full text-xs pl-9 pr-4 py-2 border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500 placeholder-slate-400"
                  />
                </div>
              </div>

              {filteredHistory.length === 0 ? (
                <div className="text-center py-10 border border-dashed border-slate-100 rounded-xl bg-slate-50/30">
                  <BookOpen className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                  <p className="text-xs font-semibold text-slate-500">No conversions tracked</p>
                  <p className="text-[11px] text-slate-400 mt-1">Conversions you perform will reside here securely.</p>
                </div>
              ) : (
                <div className="space-y-3 max-h-[400px] overflow-y-auto pr-1">
                  {filteredHistory.map((session) => (
                    <div 
                      key={session.id}
                      onClick={() => window.open(session.documentUrl, '_blank')}
                      className="group border border-slate-100 hover:border-blue-100 rounded-xl p-4 bg-slate-50/10 hover:bg-slate-50/50 transition-all cursor-pointer flex items-center justify-between gap-4"
                    >
                      <div className="flex items-center gap-3">
                        <div className="p-2 h-10 w-10 shrink-0 bg-blue-50 text-blue-600 rounded-lg flex items-center justify-center">
                          <FileText className="w-5 h-5" />
                        </div>
                        <div className="min-w-0">
                          <h4 className="font-semibold text-sm text-slate-800 truncate group-hover:text-blue-600 transition-colors">
                            {session.title}
                          </h4>
                          <p className="text-[11px] text-[#64748b] truncate mt-0.5">
                            Original: {session.sourceFileName}
                          </p>
                          <p className="text-[9px] text-[#94a3b8] mt-1 flex items-center gap-1">
                            <Calendar className="w-3 h-3" />
                            <span>{session.timestamp}</span>
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <button 
                          onClick={(e) => removeHistoryItem(session.id, e)}
                          className="p-1.5 opacity-0 group-hover:opacity-100 hover:bg-red-50 text-slate-400 hover:text-red-500 rounded-lg transition-all"
                          title="Remove from history"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                        <span className="p-1.5 bg-white border border-slate-100 group-hover:border-blue-100 group-hover:text-blue-500 rounded-lg text-slate-400 shadow-sm transition-all">
                          <ExternalLink className="w-4 h-4" />
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

        </div>
      </main>
    </div>
  );
}

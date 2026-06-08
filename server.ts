import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type } from "@google/genai";

const app = express();
const PORT = 3000;

// Body parser with 50mb limit for PDF files encoded as base64
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

// Lazy initializer for Gemini client to prevent crashing on boot if the key is absent
let aiClient: GoogleGenAI | null = null;
function getGeminiClient(): GoogleGenAI {
  if (!aiClient) {
    const key = process.env.GEMINI_API_KEY;
    if (!key) {
      throw new Error("GEMINI_API_KEY environment variable is required.");
    }
    aiClient = new GoogleGenAI({
      apiKey: key,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build'
        }
      }
    });
  }
  return aiClient;
}

// Health check endpoint
app.get("/api/health", (req, res) => {
  res.json({ status: "active", uptime: process.uptime() });
});

// Proxy endpoint to retrieve a Google Doc's content securely to bypass browser CORS limitations
app.get("/api/proxy-docs/:documentId", async (req, res) => {
  const { documentId } = req.params;
  const authHeader = req.headers.authorization;
  if (!authHeader) {
    res.status(401).json({ error: "Missing authorization header inside proxy request." });
    return;
  }
  
  try {
    // Export the Google Doc to HTML via the Drive API.
    // This is fully supported by the drive.file scope which is already authenticated and active.
    const url = `https://www.googleapis.com/drive/v3/files/${documentId}/export?mimeType=text/html`;
    const response = await fetch(url, {
      method: "GET",
      headers: {
        "Authorization": authHeader,
      },
    });
    
    if (!response.ok) {
      const errText = await response.text();
      res.status(response.status).json({ error: `Google Drive HTML Export returned error: ${errText}` });
      return;
    }
    
    const htmlContent = await response.text();
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(htmlContent);
  } catch (error: any) {
    console.error("[CORS Proxy Docs Error]:", error);
    res.status(500).json({ error: error?.message || "Internal server error during Google Docs proxy fetch." });
  }
});

// PDF Conversion endpoint using Gemini API
app.post("/api/convert-pdf", async (req, res) => {
  const fileName = req.body?.fileName || "unnamed.pdf";
  const pdfBase64 = req.body?.pdfBase64;
  
  try {
    console.log(`[PDF Converter] Incoming document: "${fileName}"`);
    console.log(`[PDF Converter] Base64 string payload size: ${(pdfBase64 ? pdfBase64.length / (1024 * 1024) : 0).toFixed(2)} MB`);
    console.log(`[PDF Converter] Process RAM: ${(process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2)} MB heap occupied.`);

    if (!pdfBase64) {
      console.warn("[PDF Converter] Missing base64 payload");
      res.status(400).json({ error: "Missing pdfBase64 content inside the payload." });
      return;
    }

    const ai = getGeminiClient();

    console.log("[PDF Converter] Dispatching prompt & file to Gemini API...");
    // Standard instruction to parse the document as a clean document outline
    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: [
        {
          inlineData: {
            mimeType: "application/pdf",
            data: pdfBase64,
          }
        },
        {
          text: `You are an expert document extraction system.
Analyze the attached PDF file completely and extract its structure and core narrative.
Provide a clean structured representation containing:
1. A descriptive, cohesive title matching the main headers of the file (or a summary title if none exists).
2. A sequential sequence of structural elements (\`heading_1\`, \`heading_2\`, \`heading_3\`, \`paragraph\`, or \`bullet_list_item\`) capturing text, subheads, bullet arrays, and core details exact and styled appropriately.
Do not skip substantial text block transcripts; provide real, readable content. Double check headers, lists, and spacing elements to build an editable, high fidelity Google Doc structure.`
        }
      ],
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            title: {
              type: Type.STRING,
              description: "Elegant, concise title for the Google Doc."
            },
            blocks: {
              type: Type.ARRAY,
              description: "Array of content blocks to put in the Google Doc sequentially.",
              items: {
                type: Type.OBJECT,
                properties: {
                  type: {
                    type: Type.STRING,
                    description: "The paragraph element style.",
                    enum: ["heading_1", "heading_2", "heading_3", "paragraph", "bullet_list_item"]
                  },
                  text: {
                    type: Type.STRING,
                    description: "Text inside the block. Bullet items should not include the bullet character (e.g., - or *), as the document formatting will apply it."
                  }
                },
                required: ["type", "text"]
              }
            }
          },
          required: ["title", "blocks"]
        }
      }
    });

    if (!response.text) {
      throw new Error("Gemini returned empty transcription.");
    }

    console.log("[PDF Converter] Gemini extraction success. Sanitizing output response format...");
    let rawText = response.text.trim();
    
    // Safely remove any accidental markdown wrapping backticks from Gemini
    if (rawText.startsWith("```")) {
      const match = rawText.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
      if (match) {
        rawText = match[1].trim();
      }
    }

    const parsedResult = JSON.parse(rawText);
    console.log(`[PDF Converter] Successfully extracted "${parsedResult.title}" with ${parsedResult.blocks?.length || 0} formatting blocks.`);
    res.json({ success: true, ...parsedResult });
  } catch (error: any) {
    console.error("PDF Parsing Server Error:", error);
    res.status(500).json({ error: error?.message || "An error occurred during PDF transcription." });
  }
});

// Configure Vite middleware or static serving
async function setupServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    // SPA routing fallback
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[Server] Running and listening on http://0.0.0.0:${PORT}`);
  });
}

setupServer();

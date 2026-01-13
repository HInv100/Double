/**
 * Dual Sheet Relay Server - FIXED: Uses startsWith() for AI rating lookup
 * Posts to Main + Backup sheets with deduplication and AI ratings
 */

const express = require('express');
const cors = require('cors');
const { google } = require('googleapis');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

// Sheet IDs
const SHEET_IDS = {
  MAIN: '19t9OUTkR21TEkRQeAoOHpdiaeIfTHTsnRAu_aWqOT7M',
  BACKUP: '1IZEIIzNWsDtLsHFP4-DwzKg_s13MHdyNYPm1Xhi9cWE',
  VLOOKUP: '1YMTMlhGsE4IZ6TMnTEj8vVH7UGMuPdE2FHNirMafB1c'
};

const VLOOKUP_TAB = 'All_Cryptos';
let vlookupData = [];
let vlookupLastFetch = 0;
const VLOOKUP_CACHE_MS = 3600000; // 1 hour cache

let sheetsAPI = null;

// Initialize Google Sheets API
async function initSheetsAPI() {
  if (sheetsAPI) return sheetsAPI;
  
  try {
    const auth = new google.auth.GoogleAuth({
      credentials: {
        type: 'service_account',
        project_id: process.env.GOOGLE_PROJECT_ID,
        private_key_id: process.env.GOOGLE_PRIVATE_KEY_ID,
        private_key: process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
        client_email: process.env.GOOGLE_CLIENT_EMAIL,
        client_id: process.env.GOOGLE_CLIENT_ID,
        auth_uri: 'https://accounts.google.com/o/oauth2/auth',
        token_uri: 'https://oauth2.googleapis.com/token',
        auth_provider_x509_cert_url: 'https://www.googleapis.com/oauth2/v1/certs',
        client_x509_cert_url: process.env.GOOGLE_CERT_URL
      },
      scopes: ['https://www.googleapis.com/auth/spreadsheets']
    });
    
    sheetsAPI = google.sheets({ version: 'v4', auth });
    console.log('✅ Google Sheets API initialized');
    return sheetsAPI;
  } catch (error) {
    console.error('❌ Failed to initialize Sheets API:', error.message);
    throw error;
  }
}

// Fetch VLOOKUP data (cached)
async function fetchVLOOKUPData() {
  const now = Date.now();
  if (vlookupData.length > 0 && (now - vlookupLastFetch) < VLOOKUP_CACHE_MS) {
    return vlookupData;
  }
  
  try {
    const api = await initSheetsAPI();
    const response = await api.spreadsheets.values.get({
      spreadsheetId: SHEET_IDS.VLOOKUP,
      range: `${VLOOKUP_TAB}!A:D`
    });
    
    const rows = response.data.values || [];
    
    // Build lookup array: Col B = symbol, Col D = status (PASS/FAIL)
    vlookupData = rows.slice(1).map(row => ({
      symbol: String(row[1] || '').trim().toUpperCase(),  // Column B
      status: String(row[3] || '').trim().toUpperCase()   // Column D
    })).filter(item => item.symbol && item.status);
    
    // CRITICAL: Sort by symbol length descending for longest-match-first
    vlookupData.sort((a, b) => b.symbol.length - a.symbol.length);
    
    vlookupLastFetch = now;
    console.log(`✅ VLOOKUP: ${vlookupData.length} records loaded (sorted for startsWith matching)`);
    
    return vlookupData;
  } catch (error) {
    console.error('❌ Failed to fetch VLOOKUP data:', error.message);
    return vlookupData; // Return cached data if available
  }
}

// FIXED: Get AI rating using startsWith() - longest match wins
function getAIRating(baseSymbol) {
  if (!baseSymbol || vlookupData.length === 0) return 'DYDD - No Match';
  
  baseSymbol = String(baseSymbol).toUpperCase().trim();
  
  // First try exact match
  let lookup = vlookupData.find(item => item.symbol === baseSymbol);
  
  // If no exact match, try startsWith (vlookupData is sorted by length descending)
  if (!lookup) {
    lookup = vlookupData.find(item => baseSymbol.startsWith(item.symbol));
  }
  
  if (!lookup) return 'DYDD - No Match';
  
  if (lookup.status === '✅ PASS' || lookup.status === 'PASS') return 'Comfortable';
  if (lookup.status === '⛔ FAIL' || lookup.status === 'FAIL') return 'Uncomfortable';
  if (lookup.status.includes('REVIEW')) return 'Questionable';
  
  return 'DYDD - No Match';
}

// Compare PIF vs AI ratings
function getCompareStatus(pifRating, aiRating) {
  const normalize = (r) => {
    if (!r) return 'UNKNOWN';
    const upper = String(r).toUpperCase().trim();
    if (upper.includes('COMFORTABLE') && !upper.includes('UNCOMFORTABLE')) return 'COMFORTABLE';
    if (upper.includes('UNCOMFORTABLE')) return 'UNCOMFORTABLE';
    if (upper.includes('QUESTIONABLE')) return 'QUESTIONABLE';
    if (upper.includes('NONE')) return 'NONE';
    return 'UNKNOWN';
  };
  
  const pifNorm = normalize(pifRating);
  const aiNorm = normalize(aiRating);
  
  // If either is unknown, can't compare
  if (pifNorm === 'UNKNOWN' || aiNorm === 'UNKNOWN') return '⚪ N/A';
  
  // Check agreement
  return (pifNorm === aiNorm) ? '✅ AGREE' : '⚠️ CONFLICT';
}

// Deduplicate by base symbol (keep first occurrence)
function deduplicateByBaseSymbol(data) {
  const seen = new Set();
  return data.filter(row => {
    const baseSymbol = row[3]; // Column D = Base Symbol
    if (!baseSymbol || seen.has(baseSymbol)) return false;
    seen.add(baseSymbol);
    return true;
  });
}

// Write to sheet
async function writeToSheet(sheetId, headers, data, filteredData, isBackupSheet = false) {
  const api = await initSheetsAPI();
  
  let processedData = data;
  let processedHeaders = headers;
  
  if (isBackupSheet) {
    // Fetch fresh VLOOKUP data
    await fetchVLOOKUPData();
    
    // Deduplicate by base symbol
    processedData = deduplicateByBaseSymbol(data);
    console.log(`📊 Backup: ${processedData.length} unique base symbols (from ${data.length} total)`);
    
    // Add AI Rating (G) and Compare (H) columns
    processedData = processedData.map(row => {
      const pifRating = row[5];  // Col F = PIF Rating
      const baseSymbol = row[3]; // Col D = Base Symbol
      const symbol = row[2];     // Col C = Full Symbol
      
      // Try base symbol first, then full symbol
      let aiRating = getAIRating(baseSymbol);
      if (aiRating === 'DYDD - No Match' && symbol !== baseSymbol) {
        aiRating = getAIRating(symbol);
      }
      
      const compareStatus = getCompareStatus(pifRating, aiRating);
      const mainTimestamp = row[12]; // Col M from main data
      const backupTimestamp = new Date().toLocaleString('en-US', {
        timeZone: 'America/Los_Angeles',
        month: '2-digit', day: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit', timeZoneName: 'short'
      });
      
      return [
        row[0], row[1], row[2], row[3], row[4], row[5], // A-F (unchanged)
        aiRating, compareStatus,                         // G-H (NEW)
        row[6], row[7], row[8], row[9], row[10], row[11], // I-N (shifted from G-L)
        mainTimestamp, backupTimestamp                   // O-P (NEW)
      ];
    });
    
    processedHeaders = [
      'Rank', 'Name', 'Symbol', 'Base Symbol', 'Exchange', 'Rating',
      'AI Rating', 'Compare',
      'Price Change % 24h', 'Volume 24h', 'Price', 'Vol Change % 24h',
      'Tech Rating', 'Timestamp (PST)',
      'Main Sheet Updated (PST)', 'This Sheet Updated (PST)'
    ];
  }
  
  // Clear appropriate range
  const clearRange = isBackupSheet ? 'Qualified!A:P' : 'Qualified!A:M';
  
  try {
    await api.spreadsheets.values.clear({
      spreadsheetId: sheetId,
      range: clearRange
    });
  } catch (e) {
    console.log(`Warning: Could not clear ${clearRange}: ${e.message}`);
  }
  
  // Write data
  const values = [processedHeaders, ...processedData];
  
  await api.spreadsheets.values.update({
    spreadsheetId: sheetId,
    range: 'Qualified!A1',
    valueInputOption: 'RAW',
    resource: { values }
  });
  
  console.log(`✅ Wrote ${processedData.length} rows to ${isBackupSheet ? 'Backup' : 'Main'} sheet`);
}

// Health check endpoint
app.get('/health', async (req, res) => {
  try {
    await initSheetsAPI();
    await fetchVLOOKUPData();
    res.json({ 
      status: 'healthy', 
      sheetsAPI: 'connected',
      vlookupRecords: vlookupData.length,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({ 
      status: 'unhealthy', 
      error: error.message 
    });
  }
});

// Root endpoint
app.get('/', (req, res) => {
  res.json({ 
    service: 'Dual Sheet Relay',
    version: '2.0.0',
    endpoints: ['/health', '/post-data'],
    status: 'running'
  });
});

// Main data endpoint
app.post('/post-data', async (req, res) => {
  const startTime = Date.now();
  
  try {
    const { headers, data, filteredData } = req.body;
    
    if (!headers || !data || data.length === 0) {
      return res.status(400).json({ 
        success: false, 
        error: 'Missing headers or data' 
      });
    }
    
    console.log(`📥 Received ${data.length} rows`);
    
    // Write to MAIN sheet (unchanged, 13 cols A-M)
    await writeToSheet(SHEET_IDS.MAIN, headers, data, filteredData, false);
    
    // Write to BACKUP sheet (enhanced, 16 cols A-P)
    await writeToSheet(SHEET_IDS.BACKUP, headers, data, filteredData, true);
    
    const duration = Date.now() - startTime;
    console.log(`✅ Both sheets updated in ${duration}ms`);
    
    res.json({ 
      success: true, 
      message: 'Both sheets updated',
      mainRows: data.length,
      backupRows: deduplicateByBaseSymbol(data).length,
      durationMs: duration
    });
    
  } catch (error) {
    console.error('❌ POST error:', error.message);
    res.status(500).json({ 
      success: false, 
      error: error.message 
    });
  }
});

// Start server
const PORT = process.env.PORT || 3000;

app.listen(PORT, async () => {
  console.log(`🚀 Server running on port ${PORT}`);
  
  // Initialize on startup
  try {
    await initSheetsAPI();
    await fetchVLOOKUPData();
    console.log('✅ Startup initialization complete');
  } catch (error) {
    console.error('⚠️ Startup initialization failed:', error.message);
  }
});

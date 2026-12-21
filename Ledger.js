/**
 * SYSTEM ENGINE V13: The "Private Accountant"
 * Extensible parser architecture with Deduplication.
 */

const SUPPORTED_SENDERS = [
  "santander@envio.santander.com.mx",
  "notificaciones@notificaciones.santander.com.mx",
  "notificacion@operaciones.santander.com.mx",
  "nomina@ctimex.com",
  "capitalone@notification.capitalone.com",
  "ventasecom@bebbia.com",
  "notificaciones@bebbia.com",
  "contacto@parcoapp.com",
  "googleplay-noreply@google.com"
];

const SUPPORTED_FACTURA_SENDERS = [
  "facturacion@gruporfacil.com",
  "jvrvzqzp@gmail.com",
  "facturacion@alsuper.com",
  "costco.com.mx"
];

const CONFIG = {
  SHEETS: {
    LEDGER: "Ledger",
    MAPPING: "Mapping",
    CATEGORIES: "Master_Categories",
    GROCERIES: "Groceries"
  },
  GROCERY_KEYWORDS: ["alsuper", "walmart", "costco", "sams", "oxxo"],
  GMAIL_QUERY: `is:unread (${[...SUPPORTED_SENDERS, ...SUPPORTED_FACTURA_SENDERS].map(sender => `from:${sender}`).join(' OR ')})`,
  LABELS: {
    NOMINA: PropertiesService.getScriptProperties().getProperty('NOMINA')
  },
  COLUMNS: {
    DONE: 1,
    DATE: 2,
    TYPE: 3,
    MERCHANT: 4,
    ITEM: 5,
    AMOUNT: 6,
    CURRENCY: 7,
    ACCOUNT: 8
  },
  DEDUPLICATION: {
    TIME_WINDOW_DAYS: 3, // Prevent duplicates within 3 days
    LOOKBACK_ROWS: 100   // Rows to look back for duplicates
  }
};

/**
 * Main Orchestrator
 */
function automateSpendingRecord() {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  const ledgerSheet = spreadsheet.getSheetByName(CONFIG.SHEETS.LEDGER);
  const mappingSheet = spreadsheet.getSheetByName(CONFIG.SHEETS.MAPPING);
  const grocerySheet = spreadsheet.getSheetByName(CONFIG.SHEETS.GROCERIES) || spreadsheet.insertSheet(CONFIG.SHEETS.GROCERIES);
  
  ensureLedgerHeaders(ledgerSheet);
  ensureLedgerHeaders(grocerySheet, true);
  const mappingStore = new MappingStore(mappingSheet);
  const ledgerManager = new LedgerManager(ledgerSheet);
  const groceryManager = new LedgerManager(grocerySheet);

  const threads = GmailApp.search(CONFIG.GMAIL_QUERY);
  console.log(`Found ${threads.length} threads to process.`);
  
  threads.forEach(thread => {
    const messages = thread.getMessages();
    
    messages.forEach(message => {
      if (!message.isUnread()) return;

      const context = {
        from: message.getFrom().toLowerCase(),
        date: message.getDate(),
        body: message.getPlainBody(),
        bodyHtml: message.getBody(),
        attachments: message.getAttachments()
      };

      const result = parseTransaction(context);
      
      if (result && result.success) {
        const rows = result.multiRow ? result.rows : [result];
        
        rows.forEach(row => {
          const isGrocery = !result.isFactura && CONFIG.GROCERY_KEYWORDS.some(keyword => 
            row.merchant.toLowerCase().includes(keyword.toLowerCase())
          );

          ledgerManager.appendTransaction(context.date, row.type, row.merchant, row.item || "", row.amount, row.currency, row.account || "", row.formula);
          if (row.type === "Expense") {
            mappingStore.addIfNeeded(row.merchant, row.item || "");
          }

          if (isGrocery) {
            groceryManager.appendTransaction(context.date, row.type, row.merchant, row.item || "", row.amount, row.currency, row.account || "", row.formula);
          }
        });

        finalizeEmail(message, thread, result.isNomina);
      } else {
        message.markRead(); // Still mark as read even if failed to parse, to avoid loops
      }
    });
  });

  // Save any new mapping entries in bulk
  mappingStore.save();
}

/**
 * Extensible Parser Registry
 * To add a new merchant email, just add the parser logic here and the email to SUPPORTED_SENDERS.
 */
const ParserRegistry = [
  {
    match: (context) => context.from.includes("nomina@ctimex.com"),
    parse: (context) => processNomina(context)
  },
  {
    match: (context) => SUPPORTED_FACTURA_SENDERS.some(sender => context.from.includes(sender)),
    parse: (context) => processFactura(context)
  },
  {
    match: (context) => context.from.includes("capitalone"),
    parse: (context) => {
      const result = Parsers.capitalOne(context.body);
      return { success: result.amount > 0, type: "Expense", merchant: result.merchant, amount: result.amount, currency: "USD", account: result.account, isNomina: false };
    }
  },
  {
    match: (context) => context.from.includes("santander"),
    parse: (context) => {
      const result = Parsers.santander(context.body, context.bodyHtml);
      return { success: result.amount > 0, type: "Expense", merchant: result.merchant, amount: result.amount, currency: "MXN", account: result.account, isNomina: false };
    }
  },
  {
    match: (context) => context.from.includes("bebbia.com"),
    parse: (context) => {
      const result = Parsers.bebbia(context.bodyHtml);
      return { success: result.amount > 0, type: "Expense", merchant: result.merchant, amount: result.amount, currency: "MXN", account: result.account, isNomina: false };
    }
  },
  {
    match: (context) => context.from.includes("parcoapp.com"),
    parse: (context) => {
      const result = Parsers.parco(context.bodyHtml);
      return { success: result.amount > 0, type: "Expense", merchant: result.merchant, amount: result.amount, currency: "MXN", account: result.account, isNomina: false };
    }
  },
  {
    match: (context) => context.from.includes("googleplay-noreply@google.com"),
    parse: (context) => {
      const result = Parsers.googlePlay(context.body, context.bodyHtml);
      return { success: result.amount > 0, type: "Expense", merchant: result.merchant, amount: result.amount, currency: "USD", account: result.account, isNomina: false, formula: result.formula };
    }
  }
];

function parseTransaction(context) {
  for (const parser of ParserRegistry) {
    if (parser.match(context)) {
      return parser.parse(context);
    }
  }
  return { success: false };
}

const Parsers = {
  capitalOne: function(body) {
    const merchantMatch = body.match(/at\s+([^,]+),\s+a\s+pending/i) || body.match(/Merchant:\s*(.*)/i);
    const amountMatch = body.match(/amount\s+of\s+\$([\d,.]+)/i) || body.match(/Amount:\s*\$([\d,.]+)/i);
    const accountMatch = body.match(/ending in (\d{4})/i);
    return {
      merchant: merchantMatch ? merchantMatch[1].trim() : "Capital One Purchase",
      amount: amountMatch ? parseFloat(amountMatch[1].replace(/,/g, '')) : 0,
      account: accountMatch ? accountMatch[1] : ""
    };
  },

  santander: function(body, bodyHtml) {
      // Normalize HTML: strip tags and decode accents so "LikeU cashback" emails
      // ("Tu compra ha sido registrada.") parse with plain-text regexes.
      const stripped = (bodyHtml || "")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&aacute;/gi, "á").replace(/&eacute;/gi, "é").replace(/&iacute;/gi, "í")
        .replace(/&oacute;/gi, "ó").replace(/&uacute;/gi, "ú").replace(/&ntilde;/gi, "ñ")
        .replace(/&Aacute;/gi, "Á").replace(/&[a-z]+;/gi, " ")
        .replace(/\s+/g, " ");
      const text = ((body || "") + " " + stripped);

      let amountMatch = bodyHtml.match(/[Mm]onto:?(?:<\/span>)?(?:<br>)?\s*(?:de\s+)?\$?([\d,.]+)/) || 
                         bodyHtml.match(/[Mm]onto:?(?:<[^>]+>)*\s*\$?([\d,.]+)/i) || 
                         bodyHtml.match(/monto\s+de\s+(?:<[^>]+>)*\$?([\d,.]+)(?:<[^>]+>)*\s+pesos/i);
      // New LikeU format: "Monto: $597.00 MXN"
      if (!amountMatch) amountMatch = stripped.match(/Monto\s*:?\s*\$?\s*([\d,.]+)/i);
      // Old LikeU format: "por $496.00 M.N."
      if (!amountMatch) amountMatch = text.match(/por\s+\$?\s*([\d,.]+)\s*M\.?\s*N\.?/i);
      const amount = amountMatch ? parseFloat(amountMatch[1].replace(/,/g, '')) : 0;

      let accountMatch = bodyHtml.match(/terminada en (\d{4})/i) || bodyHtml.match(/\*{4}(\d{4})/i) || bodyHtml.match(/cuenta\s*(\*{4})?(\d{4})/i);
      // LikeU formats use "terminación"/"terminacion" (new: "**5474", old: "4996")
      if (!accountMatch) accountMatch = stripped.match(/terminaci[oó]n\s*:?\s*\*{0,4}(\d{4})/i);
      if (!accountMatch) accountMatch = text.match(/terminaci[oó]n\s*:?\s*\*{0,4}(\d{4})/i);
      const account = accountMatch ? accountMatch[1] : "";

      let merchant = "Santander Merchant";
      const merchantHTML = bodyHtml.match(/Comercio:?(?:<\/span>)?(?:<br>)?\s*([\w\s*.-]+?)(?:\s*<br>|\s*<span)/i);
      const merchantService = body.match(/servicio\s+(.+?)\s+con cargo/i);
      const merchantStandard = body.match(/comercio\s+(.+?)\s+con tu tarjeta/i);
      // New LikeU: "Comercio: ALSUPER INDUSTRIAS" before "Fecha y hora:"
      const merchantLikeU = stripped.match(/Comercio\s*:?\s*(.+?)\s*Fecha y hora/i);
      // Old LikeU: "en el comercio POLLO FELIZ 19, el 23 de..."
      const merchantLikeUOld = text.match(/en el comercio\s+(.+?)\s*,/i);

      if (merchantHTML) merchant = merchantHTML[1].trim();
      else if (merchantService) merchant = merchantService[1].trim();
      else if (merchantStandard) merchant = merchantStandard[1].trim();
      else if (merchantLikeU) merchant = merchantLikeU[1].trim();
      else if (merchantLikeUOld) merchant = merchantLikeUOld[1].trim();

      return {
        merchant: merchant.replace(/\n|\r/g, "").replace(/\s+/g, " ").trim(),
        amount: amount,
        account: account
      };
    },

  bebbia: function(bodyHtml) {
    const amountMatch = bodyHtml.match(/\$\s*([\d,.]+)/);
    const amount = amountMatch ? parseFloat(amountMatch[1].replace(/,/g, '')) : 0;
    return {
      merchant: "Bebbia",
      amount: amount,
      account: "4996"
    };
  },

  parco: function(bodyHtml) {
    // Parco uses a table cell with specific styling for merchant and amount
    const regex = /font-size:\s*20px;\s*font-weight:\s*bold[^>]*>([^<]+)<\/td>[\s\S]*?font-size:\s*20px;\s*font-weight:\s*bold[^>]*>\$([\d,.]+)/i;
    const match = bodyHtml.match(regex);
    
    let merchant = "Parco App";
    let amount = 0;
    
    if (match) {
      merchant = match[1].trim();
      amount = parseFloat(match[2].replace(/,/g, ''));
    } else {
      const fallbackAmountMatch = bodyHtml.match(/\$\s*([\d,.]+)/);
      if (fallbackAmountMatch) amount = parseFloat(fallbackAmountMatch[1].replace(/,/g, ''));
    }

    if (merchant !== "Parco App") merchant += " (Parco)";

    return {
      merchant: merchant,
      amount: amount,
      account: "4996"
    };
  },

  googlePlay: function(body, bodyHtml) {
    const text = body || bodyHtml || "";
    
    // 1. Amount (Total)
    const amountMatch = text.match(/Total:?\s*(?:<\/?[^>]+>)*\s*\$?([\d,.]+)/i);
    let amount = amountMatch ? parseFloat(amountMatch[1].replace(/,/g, '')) : 0;
    
    // 2. Account / Payment Method
    const accountMatch = text.match(/Payment method:?[\s\S]*?(\d{4})/i);
    const account = accountMatch ? accountMatch[1] : "";
    
    // 3. Merchant / Item / Developer
    const itemMatch = text.match(/Item\s+Price\s*(?:<\/?[^>]+>)*\s*\r?\n\s*([^$\n\r]+?)(?:\s*(?:<\/?[^>]+>)*\s*\$|\r?\n)/i) ||
                      text.match(/Item\s*(?:<\/?[^>]+>)*\s*Price\s*(?:<\/?[^>]+>)*\s*([^$\n\r]+?)(?:\s*(?:<\/?[^>]+>)*\s*\$)/i);
    
    let merchant = "Google Play";
    if (itemMatch) {
      merchant = itemMatch[1].replace(/<\/?[^>]+(>|$)/g, "").replace(/\s+/g, " ").trim();
      merchant = merchant.replace(/\s*\/month\s*/i, "").replace(/\s*\/year\s*/i, "");
      if (!merchant.toLowerCase().includes("google play")) {
        merchant += " (Google Play)";
      }
    } else {
      const developerMatch = text.match(/subscription from (.+?) on Google Play/i);
      if (developerMatch) {
        merchant = `Google Play - ${developerMatch[1].trim()}`;
      }
    }

    // 4. Currency Detection & Conversion (MXN to USD)
    const isMxn = text.includes("VAT") || text.includes("IVA") || amount > 50;
    let formula = null;
    if (isMxn) {
      const originalAmountStr = amountMatch ? amountMatch[1].replace(/,/g, '') : amount.toString();
      formula = `=${originalAmountStr} / GOOGLEFINANCE("CURRENCY:USDMXN")`;
      let mxnToUsdRate = 1 / 20; // Default fallback
      try {
        if (typeof UrlFetchApp !== 'undefined') {
          const response = UrlFetchApp.fetch("https://open.er-api.com/v6/latest/USD");
          const data = JSON.parse(response.getContentText());
          if (data && data.rates && data.rates.MXN) {
            mxnToUsdRate = 1 / data.rates.MXN;
          }
        }
      } catch (e) {
        console.error("Failed to fetch exchange rate, using fallback: " + e);
      }
      amount = Math.round((amount * mxnToUsdRate) * 100) / 100;
    }
    
    return {
      merchant: merchant,
      amount: amount,
      account: account,
      formula: formula
    };
  }
};

/**
 * Deduplication & Write Logic
 */
class LedgerManager {
  constructor(sheet) {
    this.sheet = sheet;
    this.isLedger = sheet.getName() === CONFIG.SHEETS.LEDGER;
    this.isGrocery = sheet.getName() === CONFIG.SHEETS.GROCERIES;
    this.recentTransactions = [];
    this.loadRecent();
  }

  loadRecent() {
    const lastRow = this.sheet.getLastRow();
    if (lastRow <= 1) return;
    
    const startRow = Math.max(2, lastRow - CONFIG.DEDUPLICATION.LOOKBACK_ROWS + 1);
    const numRows = lastRow - startRow + 1;
    
    const cols = this.isLedger ? 8 : 7;
    const data = this.sheet.getRange(startRow, 1, numRows, cols).getValues();
    
    this.recentTransactions = data.map(row => {
      const offset = this.isLedger ? 1 : 0;
      return {
        date: new Date(row[offset + 0]),
        type: row[offset + 1],
        merchant: row[offset + 2],
        item: row[offset + 3],
        amount: parseFloat(row[offset + 4]),
        currency: row[offset + 5]
      };
    });
  }

  isDuplicate(date, type, merchant, item, amount, currency) {
    if (type !== "Expense") return false; // Usually only expenses are duplicated via notifications
    
    const threshold = CONFIG.DEDUPLICATION.TIME_WINDOW_DAYS * 24 * 60 * 60 * 1000;
    const targetDate = new Date(date);
    
    return this.recentTransactions.some(transaction => {
      if (!transaction.date || isNaN(transaction.amount)) return false;
      if (transaction.type !== type || transaction.currency !== currency) return false;
      
      // Robust check for items from facturas
      if (transaction.merchant !== merchant) return false;
      if (item && transaction.item !== item) return false; // Always check item description if provided
      if (!this.isGrocery && transaction.item !== item) return false;
      
      const timeDiff = Math.abs(targetDate - transaction.date);
      const isSameAmount = Math.abs(transaction.amount - amount) < 0.01;
      
      return timeDiff <= threshold && isSameAmount;
    });
  }

  appendTransaction(date, type, merchant, item, amount, currency, account, formula = null) {
    if (this.isDuplicate(date, type, merchant, item, amount, currency)) {
      console.log(`Skipping duplicate transaction: ${merchant} | ${item} for ${amount} ${currency}`);
      return false; // Not added
    }
    
    const writeAmount = formula || amount;
    const rowData = this.isLedger 
      ? [false, date, type, merchant, item || "", writeAmount, currency, account || ""]
      : [date, type, merchant, item || "", writeAmount, currency, account || ""];
      
    // Smart append to avoid skipping over pre-filled checkbox columns
    const lastRow = this.sheet.getLastRow();
    let targetRow = -1;
    
    if (lastRow > 1) {
      const dateCol = this.isLedger ? 2 : 1;
      const checkRows = Math.min(lastRow, 500); // Check up to 500 rows up
      const startCheck = lastRow - checkRows + 1;
      const dates = this.sheet.getRange(startCheck, dateCol, checkRows, 1).getValues();
      
      for (let i = checkRows - 1; i >= 0; i--) {
        if (dates[i][0] === "") {
          targetRow = startCheck + i;
        } else {
          break; // Hit actual data
        }
      }
    }

    if (targetRow !== -1) {
      this.sheet.getRange(targetRow, 1, 1, rowData.length).setValues([rowData]);
    } else {
      this.sheet.appendRow(rowData);
      targetRow = this.sheet.getLastRow();
    }

    // Format the first column as a checkbox if this is the Ledger sheet
    if (this.isLedger) {
      this.sheet.getRange(targetRow, 1).insertCheckboxes();
    }

    console.log(`Added transaction to ${this.sheet.getName()}: ${merchant} | ${item} for ${amount} ${currency}`);
    
    // Add to recent memory so we don't duplicate within the same batch
    this.recentTransactions.push({ 
      date: new Date(date), 
      type: type, 
      merchant: merchant,
      item: item || "",
      amount: amount, 
      currency: currency 
    });
    
    return true; // Added successfully
  }
}

/**
 * Handles Merchant Mapping with Caching
 */
class MappingStore {
  constructor(sheet) {
    this.sheet = sheet;
    const existingData = sheet.getLastRow() > 1 ? sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues() : [];
    this.existingMerchants = new Set(
      existingData.map(row => `${row[0] || ""}|${row[1] || ""}`)
    );
    this.newMerchants = [];
  }

  addIfNeeded(merchant, item) {
    const key = `${merchant || ""}|${item || ""}`;
    if ((merchant || item) && !this.existingMerchants.has(key)) {
      this.newMerchants.push([merchant || "", item || "", "", ""]);
      this.existingMerchants.add(key);
    }
  }

  save() {
    if (this.newMerchants.length > 0) {
      this.sheet.getRange(this.sheet.getLastRow() + 1, 1, this.newMerchants.length, 4).setValues(this.newMerchants);
      console.log(`Added ${this.newMerchants.length} new merchants to mapping.`);
    }
  }
}

/**
 * Ensures Ledger sheet is initialized correctly
 */
function ensureLedgerHeaders(sheet, isGrocery = false) {
  if (sheet.getLastRow() === 0) {
    if (isGrocery) {
      const headers = ["Date", "Type", "Merchant / Concept", "Item", "Amount", "Currency", "Account"];
      sheet.appendRow(headers);
      const headerRange = sheet.getRange(1, 1, 1, 7);
      headerRange.setFontWeight("bold").setBackground("#f3f3f3");
      sheet.setFrozenRows(1);
      sheet.setColumnWidth(1, 150);
      sheet.setColumnWidth(2, 100);
      sheet.setColumnWidth(3, 300);
      sheet.setColumnWidth(4, 250);
      sheet.setColumnWidth(5, 100);
      sheet.setColumnWidth(6, 80);
      sheet.setColumnWidth(7, 80);
    } else {
      const headers = ["Done", "Date", "Type", "Merchant / Concept", "Item", "Amount", "Currency", "Account"];
      sheet.appendRow(headers);
      const headerRange = sheet.getRange(1, 1, 1, 8);
      headerRange.setFontWeight("bold").setBackground("#f3f3f3");
      sheet.setFrozenRows(1);
      sheet.setColumnWidth(1, 50);
      sheet.setColumnWidth(2, 150);
      sheet.setColumnWidth(3, 100);
      sheet.setColumnWidth(4, 300);
      sheet.setColumnWidth(5, 250);
      sheet.setColumnWidth(6, 100);
      sheet.setColumnWidth(7, 80);
      sheet.setColumnWidth(8, 80);
    }
  }
}

/**
 * Final Disposition of Email
 */
function finalizeEmail(message, thread, isNomina) {
  message.markRead();
  if (isNomina) {
    fileToLabel(thread, CONFIG.LABELS.NOMINA);
  } else {
    message.moveToTrash();
  }
}

function fileToLabel(thread, labelName) {
  let label = GmailApp.getUserLabelByName(labelName);
  if (!label) {
    label = GmailApp.createLabel(labelName);
  }
  label.addToThread(thread);
  thread.moveToArchive();
}

function onEdit(event) {
  if (!event || !event.range) return;
  const sheet = event.range.getSheet();
  if (sheet.getName() !== CONFIG.SHEETS.LEDGER) return;
  
  // Check if the edit is in column 1 (Column A) and value is checked
  if (event.range.getColumn() === 1 && (event.value === "TRUE" || event.value === true)) {
    const row = event.range.getRow();
    if (row === 1) return; // Ignore header

    const spreadsheet = event.source;
    let doneSheet = spreadsheet.getSheetByName("done");
    
    if (!doneSheet) {
      doneSheet = spreadsheet.insertSheet("done");
      const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues();
      doneSheet.appendRow(headers[0].slice(1));
    }

    const numCols = sheet.getLastColumn();
    const rowData = sheet.getRange(row, 1, 1, numCols).getValues()[0];
    
    doneSheet.appendRow(rowData.slice(1));
    sheet.deleteRow(row);
  }
}

// Export for local testing
if (typeof module !== 'undefined') {
  module.exports = { Parsers };
}
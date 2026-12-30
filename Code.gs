/**
 * MTG Scanner - Backend en Google Apps Script
 *
 * Este script se pega en el editor de Apps Script (script.google.com)
 * de una Google Sheet propia, y se despliega como "Web App".
 * La app web le hace POST con los datos de cada carta escaneada
 * y este script agrega una fila a la hoja de la persona elegida.
 *
 * Ver README.md para el paso a paso de instalación.
 */

// Personas que pueden guardar cartas: cada una tiene su propia hoja (pestaña).
// Si cambiás esta lista, cambiá también las opciones de "owner" en index.html.
const OWNERS = ["Sindy", "Javi", "Nacho"];
const HEADERS = ["Fecha", "Imagen", "Nombre", "Edición", "Foil", "Precio USD", "Precio EUR", "Link Scryfall"];

function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    if (!OWNERS.includes(data.owner)) {
      return jsonResponse_({ status: "error", message: "Persona no válida: " + (data.owner || "(vacía)") });
    }
    const sheet = getOrCreateSheet_(data.owner);

    sheet.appendRow([
      new Date(),
      data.imageUrl ? `=IMAGE("${data.imageUrl}")` : "",
      data.name || "",
      data.setName || "",
      data.foil ? "Sí" : "No",
      data.priceUsd || "",
      data.priceEur || "",
      data.scryfallUri || "",
    ]);

    return jsonResponse_({ status: "ok", sheet: sheet.getName() });
  } catch (err) {
    return jsonResponse_({ status: "error", message: String(err) });
  }
}

function doGet(e) {
  return ContentService.createTextOutput(
    "MTG Scanner API activa. Usar POST para agregar cartas."
  );
}

function getOrCreateSheet_(name) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(HEADERS);
    sheet.setFrozenRows(1);
    sheet.setColumnWidth(2, 120); // columna de imagen más ancha
  }
  return sheet;
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}

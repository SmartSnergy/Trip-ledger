// Pulls the real helper source out of index.html and parse-receipt/index.ts so tests
// exercise the shipped code, not a copy that can drift.
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..", "..");

function loadAppHelpers() {
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const start = html.indexOf("const errMsg =");
  const end = html.indexOf("function sanEmail(");
  if (start < 0 || end < 0) throw new Error("Helper block not found in index.html — did it move?");
  const close = html.indexOf("\n}", end) + 2;
  const src = html.slice(start, close);
  // eslint-disable-next-line no-new-func
  return new Function(`${src}\nreturn { errMsg, esc, san, sanNum, sanDate, sanEmail };`)();
}

function loadItemsSum() {
  const ts = fs.readFileSync(path.join(root, "supabase", "functions", "parse-receipt", "index.ts"), "utf8");
  const m = ts.match(/function itemsSum\([^)]*\)[^{]*\{([\s\S]*?)\n\}/);
  if (!m) throw new Error("itemsSum not found in parse-receipt/index.ts");
  // eslint-disable-next-line no-new-func
  return new Function("items", m[1]);
}

// Loads date/settlement helpers from index.html.
// memberName reads MEMBERS, so we wrap it to accept members as a param (memberNameWith).
function loadDateHelpers() {
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");

  // Extract dateDiffNights (one-liner)
  const dnMatch = html.match(/function dateDiffNights\([^)]*\)\{[^\n]+\}/);
  if (!dnMatch) throw new Error("dateDiffNights not found in index.html");

  // Extract simplifyDebts (multi-line)
  const sdStart = html.indexOf("function simplifyDebts(");
  if (sdStart < 0) throw new Error("simplifyDebts not found in index.html");
  const sdEnd = html.indexOf("\n}", sdStart) + 2;
  const sdSrc = html.slice(sdStart, sdEnd);

  // memberName depends on MEMBERS global — expose as a higher-order fn so tests can inject members
  const memberNameWith = (members) => (id) => {
    const m = members.find((x) => x.id === id);
    return m ? m.name : null;
  };

  // eslint-disable-next-line no-new-func
  const fns = new Function(
    `${dnMatch[0]}\n${sdSrc}\nreturn { dateDiffNights, simplifyDebts };`
  )();

  return { ...fns, memberName: memberNameWith([]), memberNameWith };
}

module.exports = { loadAppHelpers, loadItemsSum, loadDateHelpers };

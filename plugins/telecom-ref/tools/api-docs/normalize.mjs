// Repairs multi-line single-quoted scalars whose continuation lines are not
// indented past their key (invalid YAML that some upstream 3GPP files contain).
// Edits the file in place.
import fs from "node:fs";
const f = process.argv[2];
const lines = fs.readFileSync(f, "utf8").split("\n");
const quotes = (s) => (s.replace(/''/g, "").match(/'/g) ?? []).length;
let keyIndent = -1; // indent of the key whose quoted value is still open
for (let i = 0; i < lines.length; i++) {
  const l = lines[i];
  if (keyIndent < 0) {
    const m = l.match(/^(\s*)[^\s#][^:]*:\s+'(.*)$/);
    if (m && quotes(m[2]) % 2 === 0) keyIndent = m[1].length;
  } else {
    const ind = l.match(/^\s*/)[0].length;
    if (ind <= keyIndent) lines[i] = " ".repeat(keyIndent + 2 - ind) + l;
    if (quotes(l) % 2 === 1) keyIndent = -1;
  }
}
fs.writeFileSync(f, lines.join("\n"));

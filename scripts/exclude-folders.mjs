// Các thư mục gốc trong Vault KHÔNG được đưa lên site/repo. Link từ note công khai
// trỏ vào chúng được đổi thành chữ thường (chỉ trên bản copy) để không bị 404.
import fs from 'fs';
import path from 'path';

export const EXCLUDED_FOLDERS = ['_inbox', '_archive', '_scripts', 'gemini-scribe', 'Notion Knowledge'];

export const isExcluded = (root, src) =>
  EXCLUDED_FOLDERS.includes(path.relative(root, src).split(path.sep)[0]);

const CODE = /(^[ \t]*(?:```|~~~)[\s\S]*?^[ \t]*(?:```|~~~)|`[^`\n]*`)/m;
const WIKILINK = /(!?)\[\[([^\][#|\\\n]+)(#[^\][|\\\n]*)?(?:\\?\|([^\][\n]*))?\]\]/g;
const MDLINK = /(!?)\[([^\]\n]*)\]\(<?((?![a-z]+:|#)[^)>#\n]+)(?:#[^)>\n]*)?>?\)/gi;

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

const key = (value) => value.normalize('NFC').trim().replace(/\\/g, '/').replace(/\.md$/i, '').toLowerCase();
const relativeKey = (root, file) => key(path.relative(root, file));

export function unlinkExcluded(vaultDir, contentDir) {
  const published = walk(contentDir).map((file) => relativeKey(contentDir, file));
  const excluded = EXCLUDED_FOLDERS.flatMap((folder) => walk(path.join(vaultDir, folder))).map((file) =>
    relativeKey(vaultDir, file),
  );
  const matches = (list, target, from) => {
    const relative = path.posix.normalize(path.posix.join(path.posix.dirname(from), target));
    return list.some((item) => item === target || item === relative || item.endsWith(`/${target}`));
  };

  let count = 0;
  for (const file of walk(contentDir).filter((name) => name.endsWith('.md'))) {
    const from = relativeKey(contentDir, file);
    const pointsToExcluded = (raw) => {
      const target = key(raw);
      return !matches(published, target, from) && matches(excluded, target, from);
    };
    const original = fs.readFileSync(file, 'utf8');
    const updated = original
      .split(CODE)
      .map((part, i) => {
        if (i % 2) return part; // code block / inline code: giữ nguyên
        return part
          .replace(WIKILINK, (link, embed, target, anchor, alias) => {
            if (!pointsToExcluded(target)) return link;
            count += 1;
            return embed ? '' : alias || path.posix.basename(target).replace(/\.md$/i, '');
          })
          .replace(MDLINK, (link, embed, text, target) => {
            let decoded = target;
            try { decoded = decodeURIComponent(target); } catch {}
            if (!pointsToExcluded(decoded)) return link;
            count += 1;
            return embed ? '' : text;
          });
      })
      .join('');
    if (updated !== original) fs.writeFileSync(file, updated);
  }
  return count;
}

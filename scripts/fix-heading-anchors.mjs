// Obsidian/Quartz chỉ nhận anchor khớp nguyên văn heading. Script này chạy trên
// bản copy trong quartz/content: nếu [[note#Tuần 1]] khớp đúng MỘT heading
// (vd. "🗓️ Tuần 1 — 14/04") thì ghi lại đầy đủ, còn không thì chỉ cảnh báo.
import fs from 'fs';
import path from 'path';

const WIKILINK = /\[\[([^\][#|\\\n]*)#([^\][|\\\n]+)(\\?\|[^\][\n]*)?\]\]/g;

const normalize = (text) =>
  text.normalize('NFC').replace(/[*_`=~]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.name.endsWith('.md') ? [full] : [];
  });
}

function headingsOf(markdown) {
  const headings = [];
  let fence = null;
  for (const line of markdown.split(/\r?\n/)) {
    const marker = line.match(/^\s*(```|~~~)/)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    const heading = !fence && line.match(/^#{1,6}\s+(.+?)\s*$/)?.[1];
    if (heading) headings.push(heading);
  }
  return headings;
}

export function fixHeadingAnchors(contentDir) {
  const files = walk(contentDir);
  const slugs = new Map(
    files.map((file) => [
      path.relative(contentDir, file).split(path.sep).join('/').slice(0, -3).toLowerCase(),
      file,
    ]),
  );

  const resolve = (target, source) => {
    if (!target) return source;
    const key = target.trim().replace(/\.md$/i, '').toLowerCase();
    if (slugs.has(key)) return slugs.get(key);
    const matches = [...slugs.keys()].filter((slug) => slug.endsWith(`/${key}`));
    return matches.length === 1 ? slugs.get(matches[0]) : null;
  };

  const fixed = [];
  const unresolved = [];

  for (const file of files) {
    const original = fs.readFileSync(file, 'utf8');
    const updated = original.replace(WIKILINK, (link, target, anchor, alias = '') => {
      if (anchor.startsWith('^') || anchor.includes('#')) return link;
      const targetFile = resolve(target, file);
      if (!targetFile) return link;

      const headings = headingsOf(fs.readFileSync(targetFile, 'utf8'));
      const wanted = normalize(anchor);
      if (headings.some((heading) => normalize(heading) === wanted)) return link;

      // Ranh giới để "Tuần 1" không khớp "Tuần 11-12"
      const partial = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(wanted)}(?![\\p{L}\\p{N}\\-.])`, 'u');
      const matches = headings.filter((heading) => partial.test(normalize(heading)));
      const where = `${path.relative(contentDir, file)}: ${link}`;

      if (matches.length !== 1 || /[[\]#|^]/.test(matches[0])) {
        unresolved.push(where);
        return link;
      }
      fixed.push(`${where} -> #${matches[0]}`);
      return `[[${target}#${matches[0]}${alias}]]`;
    });
    if (updated !== original) fs.writeFileSync(file, updated);
  }

  return { fixed, unresolved };
}

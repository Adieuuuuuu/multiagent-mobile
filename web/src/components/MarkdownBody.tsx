import { memo, useState, type ReactNode } from 'react';
import { copyTextToClipboard } from '../clipboard';
import { AlertTypeIcon, FileTypeIcon, IconCheck, IconCopy, type MarkdownAlertKind } from './BrandIcons';

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(code);
    if (!ok) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span>{lang || 'code'}</span>
        <button type="button" className="msg-action-btn" onClick={handleCopy} aria-label="复制代码">
          {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

function decodeLocalFileHref(rawHref: string): string {
  let s = rawHref.trim();
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '');
    if (/^\/+[a-zA-Z]:/.test(s)) s = s.replace(/^\/+/, '');
  }
  try {
    s = decodeURIComponent(s);
  } catch {
    // keep raw if malformed percent escape
  }
  return s;
}

function isLocalFileHref(href: string): boolean {
  const s = href.trim();
  if (!s) return false;
  if (/^(https?:|mailto:|tel:|javascript:|data:|#)/i.test(s)) return false;
  if (/^file:\/\//i.test(s)) return true;
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true;
  if (/^(\.\.?[\\/]|\/)/.test(s)) return true;
  if (/[\\/]/.test(s)) return true;
  if (/\.[a-zA-Z0-9]{1,8}(?:#[^\s)]*)?$/.test(s)) return true;
  return false;
}

function renderLinkLabel(label: string, isFile = false): ReactNode {
  const trimmed = label.trim();
  if (trimmed.startsWith('`') && trimmed.endsWith('`') && trimmed.length >= 2) {
    if (isFile) return trimmed.slice(1, -1);
    return <code className="inline-code">{trimmed.slice(1, -1)}</code>;
  }
  // Never pass interactive handlers inside an outer link/file-link to avoid nested interactive elements.
  return renderInline(label, undefined, undefined, 1);
}

/**
 * Glue the inline colored SVG file icon to the leading 2 characters of the filename inside a
 * `white-space: nowrap` span so the icon NEVER sits orphaned at the end of a line while the path wraps.
 */
function renderFileIconWithLabel(iconTarget: string, rawText: string, richFallback?: ReactNode): ReactNode {
  if (richFallback !== undefined) {
    return (
      <>
        <span className="md-file-lead">
          <FileTypeIcon name={iconTarget} size={14} className="md-file-icon" />
        </span>
        {richFallback}
      </>
    );
  }
  const chars = Array.from(rawText);
  // Keep short plain filenames intact with their icon so DOM text stays contiguous and never wraps mid-filename;
  // for long names or paths, glue the icon to the leading segment (e.g. "D:\" or first 2 chars) so it never orphans at EOL.
  let leadCount = 2;
  if (chars.length <= 16 && !/[\\/]/.test(rawText)) {
    leadCount = chars.length;
  } else {
    const slashIdx = chars.findIndex((ch) => ch === '\\' || ch === '/');
    if (slashIdx >= 0 && slashIdx < 12) {
      leadCount = slashIdx + 1;
    }
  }
  const lead = chars.slice(0, leadCount).join('');
  const tail = chars.slice(leadCount).join('');
  return (
    <>
      <span className="md-file-lead">
        <FileTypeIcon name={iconTarget} size={14} className="md-file-icon" />
        {lead}
      </span>
      {tail}
    </>
  );
}

function pickFileIconTarget(decodedPath: string, label: string): string {
  const cleanPath = decodedPath.split(/[?#]/)[0];
  if (/\.[a-zA-Z0-9]{1,8}$/.test(cleanPath)) return cleanPath;
  const cleanLabel = label.replace(/^`|`$/g, '').trim();
  return cleanLabel || decodedPath;
}

/**
 * Recursively render inline markdown so bold/italic/strikethrough NEVER swallow nested
 * links (`**[foo.tsx](file:///...)**`), inline code (``**`foo`**``), or URLs!
 */
function renderInline(
  text: string,
  onOpenLink?: (url: string) => void,
  onOpenFilePath?: (filePath: string) => void,
  depth = 0
): ReactNode[] {
  if (!text) return [];
  if (depth > 4) return [text];

  const nodes: ReactNode[] = [];
  const regex =
    /(`[^`]+`|<[bB][rR]\s*\/?>|\*\*\*(?!\s)(?:[\s\S]*?\S)?\*\*\*|\*\*(?!\s)(?:[^*]|\*(?!\*))+?\*\*|~~(?!\s)(?:[\s\S]*?\S)?~~|!\[([^\]]*)\]\(([^)\s]+)\)|\[([^\]]+)\]\((https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'*+,;=%]+)\)|\[([^\]]+)\]\(([^)\r\n]+)\)|(https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'*+,;=%]+)|(?<![*\w])\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\w))/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let k = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(text.slice(last, match.index));
    }
    const token = match[0];

    if (token.startsWith('`') && token.endsWith('`')) {
      const codeInner = token.slice(1, -1);
      if (onOpenFilePath && /^[a-zA-Z]:[\\/][^\r\n`]+\.[a-zA-Z0-9]{1,8}$/.test(codeInner.trim())) {
        const trimmedPath = codeInner.trim();
        nodes.push(
          <span
            key={k++}
            role="button"
            tabIndex={0}
            className="md-file-link md-file-code-link"
            title={trimmedPath}
            onClick={() => onOpenFilePath(trimmedPath)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpenFilePath(trimmedPath);
              }
            }}
          >
            {renderFileIconWithLabel(trimmedPath, codeInner)}
          </span>
        );
      } else {
        nodes.push(
          <code key={k++} className="inline-code">
            {codeInner}
          </code>
        );
      }
    } else if (/^<[bB][rR]\s*\/?>$/.test(token)) {
      nodes.push(<br key={k++} />);
    } else if (token.startsWith('***') && token.endsWith('***') && token.length > 6) {
      nodes.push(
        <strong key={k++}>
          <em>{renderInline(token.slice(3, -3), onOpenLink, onOpenFilePath, depth + 1)}</em>
        </strong>
      );
    } else if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      nodes.push(
        <strong key={k++}>
          {renderInline(token.slice(2, -2), onOpenLink, onOpenFilePath, depth + 1)}
        </strong>
      );
    } else if (token.startsWith('~~') && token.endsWith('~~') && token.length > 4) {
      nodes.push(
        <del key={k++}>
          {renderInline(token.slice(2, -2), onOpenLink, onOpenFilePath, depth + 1)}
        </del>
      );
    } else if (token.startsWith('![') && match[3]) {
      const alt = match[2] || '图片';
      const imgHref = match[3];
      nodes.push(
        <button
          key={k++}
          type="button"
          className="md-local-img-pill"
          title={imgHref}
          onClick={() => onOpenFilePath?.(decodeLocalFileHref(imgHref))}
        >
          🖼 {alt}
        </button>
      );
    } else if (match[4] && match[5]) {
      const label = match[4];
      const href = match[5];
      nodes.push(
        <a
          key={k++}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => {
            if (onOpenLink) {
              e.preventDefault();
              onOpenLink(href);
            }
          }}
        >
          {renderLinkLabel(label, false)}
        </a>
      );
    } else if (match[6] && match[7]) {
      const label = match[6];
      const rawHref = match[7].trim();
      if (isLocalFileHref(rawHref)) {
        const decodedPath = decodeLocalFileHref(rawHref);
        const iconTarget = pickFileIconTarget(decodedPath, label);
        const trimmedLabel = label.trim();
        const isPlainTextLabel =
          (trimmedLabel.startsWith('`') && trimmedLabel.endsWith('`') && trimmedLabel.length >= 2) ||
          !/[*~`!\[\]]/.test(label);
        const plainLabel =
          trimmedLabel.startsWith('`') && trimmedLabel.endsWith('`') && trimmedLabel.length >= 2
            ? trimmedLabel.slice(1, -1)
            : label;
        const innerContent = isPlainTextLabel
          ? renderFileIconWithLabel(iconTarget, plainLabel)
          : renderFileIconWithLabel(iconTarget, '', renderLinkLabel(label, true));
        nodes.push(
          onOpenFilePath ? (
            <span
              key={k++}
              role="button"
              tabIndex={0}
              className="md-file-link"
              title={decodedPath}
              onClick={() => onOpenFilePath(decodedPath)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onOpenFilePath(decodedPath);
                }
              }}
            >
              {innerContent}
            </span>
          ) : (
            <span key={k++} className="md-file-link is-static" title={decodedPath}>
              {innerContent}
            </span>
          )
        );
      } else {
        nodes.push(token);
      }
    } else if (match[8]) {
      const rawUrl = match[8];
      const cleaned = rawUrl.replace(/[.,;:!?]+$/, '');
      const trailing = rawUrl.slice(cleaned.length);
      nodes.push(
        <a
          key={k++}
          href={cleaned}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => {
            if (onOpenLink) {
              e.preventDefault();
              onOpenLink(cleaned);
            }
          }}
        >
          {cleaned}
        </a>
      );
      if (trailing) nodes.push(trailing);
    } else if (match[9] !== undefined) {
      nodes.push(<em key={k++}>{renderInline(match[9], onOpenLink, onOpenFilePath, depth + 1)}</em>);
    }

    last = match.index + token.length;
  }

  if (last < text.length) {
    nodes.push(text.slice(last));
  }
  return nodes;
}

const UL_RE = /^(\s*)[-*•]\s+(.*)$/;
const OL_RE = /^(\s*)\d+[.)]\s+(.*)$/;

function getListLineInfo(line: string): { kind: 'ul' | 'ol'; indent: number; text: string } | null {
  const ul = line.match(UL_RE);
  if (ul) return { kind: 'ul', indent: ul[1].replace(/\t/g, '  ').length, text: ul[2] };
  const ol = line.match(OL_RE);
  if (ol) return { kind: 'ol', indent: ol[1].replace(/\t/g, '  ').length, text: ol[2] };
  return null;
}

function parseListBlock(
  lines: string[],
  startIdx: number,
  baseIndent: number,
  kind: 'ul' | 'ol',
  onOpenLink?: (url: string) => void,
  onOpenFilePath?: (filePath: string) => void
): { node: ReactNode; nextIdx: number } {
  const items: ReactNode[] = [];
  let i = startIdx;

  while (i < lines.length) {
    if (!lines[i].trim()) {
      // Allow a single blank line only when followed by another list item at >= baseIndent
      let peek = i + 1;
      while (peek < lines.length && !lines[peek].trim()) peek++;
      const nextInfo = peek < lines.length ? getListLineInfo(lines[peek]) : null;
      if (nextInfo && nextInfo.indent >= baseIndent && (nextInfo.indent > baseIndent || nextInfo.kind === kind)) {
        i = peek;
        continue;
      }
      break;
    }
    const info = getListLineInfo(lines[i]);
    if (!info) break;
    if (info.indent < baseIndent) break;
    if (info.indent === baseIndent && info.kind !== kind) break;

    if (info.indent > baseIndent) {
      // Indented sub-list belongs to the preceding <li> (or becomes its own sub-list)
      const sub = parseListBlock(lines, i, info.indent, info.kind, onOpenLink, onOpenFilePath);
      if (items.length > 0) {
        const lastIdx = items.length - 1;
        const prevItem = items[lastIdx];
        items[lastIdx] = (
          <li key={`li-${lastIdx}`}>
            {(prevItem as React.ReactElement<{ children?: ReactNode }>).props.children}
            {sub.node}
          </li>
        );
      } else {
        items.push(<li key={`li-sub-${i}`}>{sub.node}</li>);
      }
      i = sub.nextIdx;
      continue;
    }

    const itemContent = renderInline(info.text, onOpenLink, onOpenFilePath);
    const children: ReactNode[] = [itemContent];
    i++;

    // Consume nested sub-list lines immediately belonging to this <li>
    while (i < lines.length) {
      let peek = i;
      while (peek < lines.length && !lines[peek].trim()) peek++;
      const nestedInfo = peek < lines.length ? getListLineInfo(lines[peek]) : null;
      if (nestedInfo && nestedInfo.indent > baseIndent) {
        const sub = parseListBlock(lines, peek, nestedInfo.indent, nestedInfo.kind, onOpenLink, onOpenFilePath);
        children.push(sub.node);
        i = sub.nextIdx;
      } else {
        break;
      }
    }

    items.push(<li key={`li-${items.length}`}>{children}</li>);
  }

  return {
    node: kind === 'ul' ? <ul key={`ul-${startIdx}`}>{items}</ul> : <ol key={`ol-${startIdx}`}>{items}</ol>,
    nextIdx: i,
  };
}

const ALERT_HEADER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+(.*))?$/i;

function parseMarkdownBlocks(
  lines: string[],
  onOpenLink?: (url: string) => void,
  onOpenFilePath?: (filePath: string) => void,
  blockDepth = 0
): ReactNode[] {
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block (supports 3+ backticks)
    const fence = line.match(/^(`{3,})([a-zA-Z0-9_+-]*)\s*$/);
    if (fence) {
      const marker = fence[1];
      const lang = fence[2] || '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith(marker)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(<CodeBlock key={key++} lang={lang} code={codeLines.join('\n')} />);
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    // Horizontal rule (---, ***, ___)
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push(<hr key={key++} className="md-hr" />);
      i++;
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const lvl = heading[1].length;
      const content = renderInline(heading[2], onOpenLink, onOpenFilePath);
      if (lvl === 1) blocks.push(<h1 key={key++}>{content}</h1>);
      else if (lvl === 2) blocks.push(<h2 key={key++}>{content}</h2>);
      else if (lvl === 3) blocks.push(<h3 key={key++}>{content}</h3>);
      else blocks.push(<h4 key={key++}>{content}</h4>);
      i++;
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const parseRow = (r: string) => {
        let s = r.trim();
        if (s.startsWith('|')) s = s.slice(1);
        if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
        const cells: string[] = [];
        let buf = '';
        let inCode = false;
        for (let ci = 0; ci < s.length; ci++) {
          const ch = s[ci];
          if (ch === '\\' && !inCode && s[ci + 1] === '|') {
            buf += '|';
            ci++;
            continue;
          }
          if (ch === '`') {
            inCode = !inCode;
            buf += ch;
            continue;
          }
          if (ch === '|' && !inCode) {
            cells.push(buf.trim());
            buf = '';
            continue;
          }
          buf += ch;
        }
        cells.push(buf.trim());
        return cells;
      };
      const headers = parseRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(parseRow(lines[i]));
        i++;
      }
      blocks.push(
        <div key={key++} className="md-table-wrap">
          <table>
            <thead>
              <tr>
                {headers.map((h, hi) => (
                  <th key={hi}>{renderInline(h, onOpenLink, onOpenFilePath)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {r.map((cell, ci) => (
                    <td key={ci}>{renderInline(cell, onOpenLink, onOpenFilePath)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    if (line.startsWith('>')) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i].startsWith('>')) {
        qLines.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      const alertMatch = qLines[0]?.trim().match(ALERT_HEADER_RE);
      if (alertMatch && blockDepth < 2) {
        const alertKind = alertMatch[1].toUpperCase() as MarkdownAlertKind;
        const bodyLines: string[] = [];
        if (alertMatch[2]?.trim()) bodyLines.push(alertMatch[2].trim());
        bodyLines.push(...qLines.slice(1));
        while (bodyLines.length > 0 && !bodyLines[0].trim()) bodyLines.shift();
        blocks.push(
          <blockquote key={key++} className={`md-alert md-alert-${alertKind.toLowerCase()}`}>
            <div className="md-alert-title">
              <AlertTypeIcon kind={alertKind} size={15} />
              <span>{alertKind}</span>
            </div>
            {bodyLines.length > 0 && (
              <div className="md-alert-body">
                {parseMarkdownBlocks(bodyLines, onOpenLink, onOpenFilePath, blockDepth + 1)}
              </div>
            )}
          </blockquote>
        );
      } else {
        blocks.push(
          <blockquote key={key++}>
            {qLines.map((ql, idx) => (
              <span key={idx}>
                {idx > 0 && <br />}
                {renderInline(ql, onOpenLink, onOpenFilePath)}
              </span>
            ))}
          </blockquote>
        );
      }
      continue;
    }

    const listStart = getListLineInfo(line);
    if (listStart) {
      const parsed = parseListBlock(lines, i, listStart.indent, listStart.kind, onOpenLink, onOpenFilePath);
      blocks.push(<div key={key++} className="md-list-wrap">{parsed.node}</div>);
      i = parsed.nextIdx;
      continue;
    }

    const paraLines: string[] = [line];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].startsWith('```') &&
      !lines[i].startsWith('#') &&
      !lines[i].startsWith('>') &&
      !/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i]) &&
      !getListLineInfo(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    blocks.push(
      <p key={key++}>
        {paraLines.map((pl, idx) => (
          <span key={idx}>
            {idx > 0 && <br />}
            {renderInline(pl, onOpenLink, onOpenFilePath)}
          </span>
        ))}
      </p>
    );
  }

  return blocks;
}

function MarkdownBodyImpl({
  text,
  onOpenLink,
  onOpenFilePath,
  selectable = false,
}: {
  text: string;
  onOpenLink?: (url: string) => void;
  onOpenFilePath?: (filePath: string) => void;
  /** Opt this rendered reply into native text selection & OS copy menu (conversation messages only). */
  selectable?: boolean;
}) {
  if (!text) return null;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  return (
    <div className="md-body" data-selectable-text={selectable ? 'true' : undefined}>
      {parseMarkdownBlocks(lines, onOpenLink, onOpenFilePath, 0)}
    </div>
  );
}

/** Memoized so streaming updates / 1s timers only re-parse markdown when the text itself changes. */
export const MarkdownBody = memo(MarkdownBodyImpl);

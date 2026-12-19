/* 简介富文本白名单：只允许 加粗/斜体/下划线/颜色/换行，渲染时重建 DOM，杜绝注入 */
(function () {
  const BLOCK_TAGS = new Set(['DIV', 'P', 'LI', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE']);
  const DROP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META',
    'SVG', 'MATH', 'IMG', 'VIDEO', 'AUDIO', 'FORM', 'INPUT', 'BUTTON',
    'TEXTAREA', 'SELECT', 'OPTION',
  ]);
  const COLOR_RE = /^(#[0-9a-fA-F]{3,8}|rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*(,\s*[\d.]+\s*)?\))$/;

  function normalizeColor(value) {
    const color = String(value || '').trim();
    return COLOR_RE.test(color) ? color : '';
  }

  function readColor(element) {
    const inline = normalizeColor(element.style && element.style.color);
    if (inline) return inline;
    // execCommand 会产出 <font color="...">，它的 color 是标签属性而不是内联样式
    return normalizeColor(element.getAttribute && element.getAttribute('color'));
  }

  function wrap(text, style) {
    let node = document.createTextNode(text);
    if (style.color) {
      const span = document.createElement('span');
      span.style.color = style.color;
      span.append(node);
      node = span;
    }
    if (style.underline) {
      const underline = document.createElement('u');
      underline.append(node);
      node = underline;
    }
    if (style.italic) {
      const em = document.createElement('em');
      em.append(node);
      node = em;
    }
    if (style.bold) {
      const strong = document.createElement('strong');
      strong.append(node);
      node = strong;
    }
    return node;
  }

  function walk(node, style, out) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.nodeValue || '').replace(/\u00a0/g, ' ');
      if (!text) return;
      // 丢掉 HTML 排版用的空白（纯空白且带换行），否则会凭空多出空行
      if (/^\s+$/.test(text) && text.includes('\n')) return;
      out.append(wrap(text, style));
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const tag = node.tagName.toUpperCase();
    if (DROP_TAGS.has(tag)) return;
    if (tag === 'BR') {
      out.append(document.createElement('br'));
      return;
    }
    const isBlock = BLOCK_TAGS.has(tag);
    // div/p 这类块级元素在浏览器里是"前后各换一行"，只在后面补 br 会把上一行粘住
    if (isBlock && out.lastChild && out.lastChild.nodeName !== 'BR') {
      out.append(document.createElement('br'));
    }
    const next = { ...style };
    if (tag === 'B' || tag === 'STRONG') next.bold = true;
    if (tag === 'I' || tag === 'EM') next.italic = true;
    if (tag === 'U' || tag === 'INS') next.underline = true;
    if (tag === 'SPAN' || tag === 'FONT') {
      const color = readColor(node);
      if (color) next.color = color;
    }
    for (const child of Array.from(node.childNodes)) walk(child, next, out);
    if (isBlock && out.lastChild && out.lastChild.nodeName !== 'BR') {
      out.append(document.createElement('br'));
    }
  }

  function fragment(html) {
    const out = document.createDocumentFragment();
    if (!html) return out;
    const doc = new DOMParser().parseFromString(`<body>${String(html)}</body>`, 'text/html');
    for (const child of Array.from(doc.body.childNodes)) walk(child, {}, out);
    // 去掉结尾多余的换行，避免简介底部留白
    while (out.lastChild && out.lastChild.nodeName === 'BR') out.removeChild(out.lastChild);
    return out;
  }

  function text(html) {
    const holder = document.createElement('div');
    holder.append(fragment(html));
    return holder.textContent || '';
  }

  window.RichIntro = { fragment, text };
})();

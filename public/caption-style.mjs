// Colors are RGBA in 8-bit sRGB. One palette for CSS previews, native overlays and ASS.
export const captionStyles = {
  clean_outline: { label: '白字描边', ink: [255,255,255,255], edge: [16,18,22,235] },
  soft_pill: { label: '柔黑底', ink: [255,255,255,255], plate: [16,18,22,199] },
  dark_ink: { label: '浅底黑字', ink: [20,22,26,255], plate: [250,248,244,230] },
};

export function captionGeometry(w,h) {
  const portrait = h > w * 1.1;
  const fontSize = Math.max(14, Math.round(portrait ? w * .056 : h * .05));
  return { fontSize, margin: Math.round(h * (portrait ? .165 : .068)),
    padX: Math.round(fontSize * .36), padY: Math.round(fontSize * .10), radius: Math.round(fontSize * .32) };
}

function cssColor([r,g,b,a]) { return `rgba(${r},${g},${b},${a/255})`; }

export function stylePreview(node, id) {
  const { ink, edge, plate } = captionStyles[id] || captionStyles.clean_outline;
  node.style.color = cssColor(ink);
  node.style.background = plate ? cssColor(plate) : 'transparent';
  node.style.textShadow = edge ? `0 1px 3px ${cssColor(edge)}, 0 0 5px ${cssColor(edge)}` : 'none';
  node.style.webkitTextStroke = edge ? `.095em ${cssColor(edge)}` : '0';
  node.style.paintOrder = 'stroke fill';
  node.style.padding = plate ? '.1em .36em' : '0';
  node.style.borderRadius = '.32em';
}

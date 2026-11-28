// Agent markdown -> WhatsApp's own markup. The small subset agents write: **bold** (WhatsApp: *bold*), _italic_ and `code`
// (the same), [text](url) (WhatsApp has no link text: "text (url)"), "- " bullets, headers as bold lines. Nothing else is
// interpreted, so unsupported markup reads as clean text.
export function renderWhatsapp(src: string): string {
  return src
    .split("\n")
    .map((line) => {
      const h = /^#{1,6}\s+(.*)$/.exec(line);
      const body = h ? `**${h[1]}**` : line.replace(/^(\s*)[-*]\s+/, "$1• ");
      return body.replace(/\[([^\]\n]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/g, "$1 ($2)").replace(/\*\*([^*\n]+?)\*\*/g, "*$1*");
    })
    .join("\n");
}

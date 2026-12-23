export type Source = { id: string; title: string; url: string; readMs: number };

/** One spelling for the ways to write a source: arXiv number, DOI, or address. */
function sameSource(written: string): string {
  const text = written.trim().replace(/[).,;:\]]+$/, "");
  const arxiv = /(?:arxiv(?:\.org\/[a-z]+\/|:\s?))(\d{4}\.\d{4,5})/i.exec(text);
  if (arxiv) return `arXiv:${arxiv[1]}`;
  const doi = /(10\.\d{4,9}\/[^\s?#]+)/.exec(text);
  if (doi) return doi[1].toLowerCase();
  return text.replace(/^https?:\/\/(www\.)?/i, "").replace(/#.*$/, "").replace(/\/+$/, "").toLowerCase();
}

/** Sources that an answer cites although nothing shows that they were opened: they may be misquoted, or not exist. */
export function citedUnread(answer: string, sources: Source[]): string[] {
  const read = new Set(sources.flatMap((source) => [sameSource(source.id), sameSource(source.url)]));
  const cited = answer.match(/https?:\/\/[^\s<>"'\])]+|arxiv:\s?\d{4}\.\d{4,5}|\b10\.\d{4,9}\/[^\s<>"'\])]+/gi) ?? [];
  return [...new Set(cited.map(sameSource))].filter((source) => !read.has(source));
}

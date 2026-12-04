// Text layer of a PDF via poppler's pdftotext. Scanned PDFs have none; the caller treats that as "no_text".
export async function pdftotext(bytes: Uint8Array): Promise<string> {
  const proc = Bun.spawn(["pdftotext", "-layout", "-enc", "UTF-8", "-l", "5", "-", "-"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  proc.stdin.write(bytes);
  await proc.stdin.end();
  const timer = setTimeout(() => proc.kill(), 15_000);
  try {
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (code !== 0) throw new Error(`pdftotext exited with ${code}`);
    return out;
  } finally {
    clearTimeout(timer);
  }
}

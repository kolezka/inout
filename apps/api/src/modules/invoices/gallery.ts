import { readFileSync } from "node:fs";
import { fail } from "../../../../../packages/contracts/src/index.ts";

/** Ready-made designs the owner copies into their own templates; never used directly for rendering. */
export interface GalleryPreset {
  slug: string;
  name: string;
  description: string;
  html: string;
}

const PRESETS: Omit<GalleryPreset, "html">[] = [
  { slug: "rejestr", name: "Rejestr", description: "Siatka i cienkie linie, numer jak w księdze." },
  { slug: "rachunek", name: "Rachunek", description: "Najpierw kwota i termin, szeryfowe nagłówki." },
  { slug: "saldo", name: "Saldo", description: "Kwota jak saldo konta, miękkie karty." },
  { slug: "wyciag", name: "Wyciąg", description: "Pozycje jak transakcje w aplikacji bankowej." },
  { slug: "kontrast", name: "Kontrast", description: "Ciemny nagłówek z kwotą, dużo bieli." },
];

export const GALLERY: GalleryPreset[] = PRESETS.map((p) => ({ ...p, html: readFileSync(new URL(`./gallery/${p.slug}.html`, import.meta.url), "utf8") }));

export function galleryPreset(slug: string): GalleryPreset {
  const p = GALLERY.find((x) => x.slug === slug);
  if (!p) throw fail("not_found", "Gallery template not found", 404);
  return p;
}

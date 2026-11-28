// Category tiles for the inset-grouped lists (Settings/Wallet style). Paths are 24×24 filled glyphs.
const FORK = "M7 2h1.5v7a2 2 0 0 1-1 1.7V22H6V10.7A2 2 0 0 1 5 9V2h1.5v6H7zm9 0c2 0 3 2.5 3 6s-1 4.5-2 4.8V22h-1.5z";
const CAR = "M5 11l1.6-4.5A2 2 0 0 1 8.5 5h7a2 2 0 0 1 1.9 1.5L19 11a2 2 0 0 1 2 2v5h-2v2h-2.5v-2h-9v2H5v-2H3v-5a2 2 0 0 1 2-2zm2.2 0h9.6l-1.2-3.5H8.4zM6.5 13.5a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5zm11 0a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5z";
const HOUSE = "M12 3l9 8h-2.5v9h-5v-6h-3v6h-5v-9H3z";
const BOLT = "M13 2L4 14h6l-1 8 9-12h-6z";
const HEART = "M12 21s-8-5.2-8-11a4.5 4.5 0 0 1 8-2.8A4.5 4.5 0 0 1 20 10c0 5.8-8 11-8 11z";
const BAG = "M8 7V6a4 4 0 1 1 8 0v1h3l1 15H4L5 7zm1.6 0h4.8V6a2.4 2.4 0 1 0-4.8 0z";
const TICKET = "M3 6h18v4a2 2 0 0 0 0 4v4H3v-4a2 2 0 0 0 0-4zm6 2v1.5h1.5V8zm0 3.25v1.5h1.5v-1.5zm0 3.25V16h1.5v-1.5z";
const BRIEF = "M9 4h6a2 2 0 0 1 2 2v1h3a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h3V6a2 2 0 0 1 2-2zm0 3h6V6H9z";
const CASH = "M2 6h20v12H2zm10 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM5 8.5v2a2 2 0 0 0 2-2zm12 0a2 2 0 0 0 2 2v-2z";
const DOC = "M6 2h8l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm7 1.5V8h4.5zM8 12h8v1.5H8zm0 3.5h8V17H8z";
const DOTS = "M5 10.5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zm7 0a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zm7 0a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3z";
export const SPARK = "M12 2l2.2 6.3L20.5 10l-6.3 2.2L12 18.5l-2.2-6.3L3.5 10l6.3-1.7zM19 15l1 2.6 2.6 1-2.6 1L19 22l-1-2.4-2.6-1 2.6-1z";

const PHONE = "M8 2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm0 3v13h8V5zm3 14.5v1h2v-1z";
const SHOP = "M3 9l1.5-5h15L21 9a3 3 0 0 1-5 2.2A3 3 0 0 1 12 12a3 3 0 0 1-4-.8A3 3 0 0 1 3 9zm2 4.5c1 .4 2.1.4 3 0a4.5 4.5 0 0 0 4 0 4.5 4.5 0 0 0 4 0c.9.4 2 .4 3 0V21H5zM10 16v5h4v-5z";
const PERSON = "M12 3a4 4 0 1 1 0 8 4 4 0 0 1 0-8zm-7 17c0-3.9 3.1-7 7-7s7 3.1 7 7v1H5z";
const LOCK = "M7 10V7a5 5 0 0 1 10 0v3h1a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V11a1 1 0 0 1 1-1zm2 0h6V7a3 3 0 0 0-6 0z";
const SEND = "M2 21l20-9L2 3v7l14 2-14 2z";
const CLOCK = "M12 2a10 10 0 1 1 0 20 10 10 0 0 1 0-20zm-1 5v6l5 3 .8-1.3-4.3-2.5V7z";
const UP = "M12 4l7 8h-4.5v8h-5v-8H5z";
const DOWN = "M12 20l-7-8h4.5V4h5v8H19z";

export const MISC = {
  phone: { path: PHONE, color: "var(--gray)" } as Tile,
  seller: { path: SHOP, color: "var(--indigo)" } as Tile,
  person: { path: PERSON, color: "var(--blue)" } as Tile,
  lock: { path: LOCK, color: "var(--gray)" } as Tile,
  ksef: { path: SEND, color: "var(--teal)" } as Tile,
  due: { path: CLOCK, color: "var(--orange)" } as Tile,
  paid: { path: CASH, color: "var(--green)" } as Tile,
  doc: { path: DOC, color: "var(--indigo)" } as Tile,
  draft: { path: DOC, color: "var(--gray)" } as Tile,
  correction: { path: DOC, color: "var(--orange)" } as Tile,
  up: { path: UP, color: "var(--red)" } as Tile,
  down: { path: DOWN, color: "var(--green)" } as Tile,
};

export interface Tile { path: string; color: string; ink?: string }

const BY_CODE: Record<string, Tile> = {
  food: { path: FORK, color: "var(--orange)" },
  transport: { path: CAR, color: "var(--blue)" },
  housing: { path: HOUSE, color: "var(--teal)" },
  utilities: { path: BOLT, color: "var(--yellow)", ink: "#000" },
  health: { path: HEART, color: "var(--red)" },
  shopping: { path: BAG, color: "var(--pink)" },
  entertainment: { path: TICKET, color: "var(--purple)" },
  business_costs: { path: BRIEF, color: "var(--brown)" },
  salary: { path: CASH, color: "var(--green)" },
  sales: { path: DOC, color: "var(--indigo)" },
  other_income: { path: CASH, color: "var(--green)" },
};

export const TOTAL = {
  income: { path: CASH, color: "var(--green)" } as Tile,
  expense: { path: BAG, color: "var(--red)" } as Tile,
  receivables: { path: DOC, color: "var(--indigo)" } as Tile,
  insights: { path: SPARK, color: "var(--indigo)" } as Tile,
};

export function tileFor(code: string | null | undefined, direction: string): Tile {
  return (code && BY_CODE[code]) || (direction === "income" ? { path: CASH, color: "var(--green)" } : { path: DOTS, color: "var(--gray)" });
}

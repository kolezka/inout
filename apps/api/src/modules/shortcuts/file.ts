// Builds the unsigned InOut shortcut. iOS imports only signed files, so the owner signs it on a Mac:
// shortcuts sign --mode anyone --input InOut.shortcut --output InOut-signed.shortcut

type Plist = string | number | boolean | Plist[] | { [k: string]: Plist };

const OBJ = "\ufffc";

function esc(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function xml(v: Plist, pad = ""): string {
  if (typeof v === "string") return `${pad}<string>${esc(v)}</string>`;
  if (typeof v === "boolean") return `${pad}<${v}/>`;
  if (typeof v === "number") return `${pad}<integer>${Math.trunc(v)}</integer>`;
  if (Array.isArray(v)) return v.length ? `${pad}<array>\n${v.map((x) => xml(x, pad + "\t")).join("\n")}\n${pad}</array>` : `${pad}<array/>`;
  const keys = Object.keys(v);
  if (!keys.length) return `${pad}<dict/>`;
  return `${pad}<dict>\n${keys.map((k) => `${pad}\t<key>${esc(k)}</key>\n${xml(v[k]!, pad + "\t")}`).join("\n")}\n${pad}</dict>`;
}

export function toXmlPlist(v: Plist): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n${xml(v)}\n</plist>\n`;
}

const text = (s: string): Plist => ({ Value: { string: s, attachmentsByRange: {} }, WFSerializationType: "WFTextTokenString" });
const token = (prefix: string, attachment: Plist): Plist => ({
  Value: { string: prefix + OBJ, attachmentsByRange: { [`{${prefix.length}, 1}`]: attachment } },
  WFSerializationType: "WFTextTokenString",
});
const walletProp = (name: "Amount" | "Merchant" | "Card or Pass"): Plist => token("", { Type: "ExtensionInput", Aggrandizements: [{ Type: "WFPropertyVariableAggrandizement", PropertyName: name }] });
const isoNow: Plist = token("", {
  Type: "CurrentDate",
  Aggrandizements: [{ Type: "WFDateFormatVariableAggrandizement", WFDateFormatStyle: "ISO 8601", WFISO8601IncludeTime: true }],
});
const field = (key: string, value: Plist): Plist => ({ WFItemType: 0, WFKey: text(key), WFValue: value });
const dict = (items: Plist[]): Plist => ({ Value: { WFDictionaryFieldValueItems: items }, WFSerializationType: "WFDictionaryFieldValue" });

const U = {
  host: "6E7A3B1C-0D5F-4C1E-9A11-3C2B7F00A000",
  token: "6E7A3B1C-0D5F-4C1E-9A11-3C2B7F00A001",
  post: "6E7A3B1C-0D5F-4C1E-9A11-3C2B7F00A002",
  id: "6E7A3B1C-0D5F-4C1E-9A11-3C2B7F00A003",
  ifGroup: "6E7A3B1C-0D5F-4C1E-9A11-3C2B7F00A004",
};

/**
 * Wallet "Transaction" input → POST /api/v1/shortcuts/transactions. The server parses the amount text
 * and derives the event id, so the shortcut needs no maths. The token is an import question.
 */
export function buildShortcut(origin: string): Plist {
  const actions: Plist[] = [
    { WFWorkflowActionIdentifier: "is.workflow.actions.gettext", WFWorkflowActionParameters: { UUID: U.host, WFTextActionText: origin } },
    { WFWorkflowActionIdentifier: "is.workflow.actions.gettext", WFWorkflowActionParameters: { UUID: U.token, WFTextActionText: "dev_WKLEJ_TOKEN" } },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.downloadurl",
      WFWorkflowActionParameters: {
        UUID: U.post,
        WFURL: { Value: { string: `${OBJ}/api/v1/shortcuts/transactions`, attachmentsByRange: { "{0, 1}": { Type: "ActionOutput", OutputUUID: U.host, OutputName: "Text" } } }, WFSerializationType: "WFTextTokenString" },
        WFHTTPMethod: "POST",
        ShowHeaders: true,
        WFHTTPHeaders: dict([field("Authorization", token("Bearer ", { Type: "ActionOutput", OutputUUID: U.token, OutputName: "Text" })), field("Content-Type", text("application/json"))]),
        WFHTTPBodyType: "JSON",
        WFJSONValues: dict([
          field("direction", text("expense")),
          field("currency", text("PLN")),
          field("amount", walletProp("Amount")),
          field("merchant", walletProp("Merchant")),
          field("cardAlias", walletProp("Card or Pass")),
          field("occurredAt", isoNow),
        ]),
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.getvalueforkey",
      WFWorkflowActionParameters: {
        UUID: U.id,
        WFDictionaryKey: "id",
        WFInput: { Value: { Type: "ActionOutput", OutputUUID: U.post, OutputName: "Contents of URL" }, WFSerializationType: "WFTextTokenAttachment" },
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.conditional",
      WFWorkflowActionParameters: {
        GroupingIdentifier: U.ifGroup,
        WFControlFlowMode: 0,
        WFCondition: 101, // "does not have any value"
        WFInput: { Type: "Variable", Variable: { Value: { Type: "ActionOutput", OutputUUID: U.id, OutputName: "Dictionary Value" }, WFSerializationType: "WFTextTokenAttachment" } },
      },
    },
    {
      WFWorkflowActionIdentifier: "is.workflow.actions.notification",
      WFWorkflowActionParameters: {
        WFNotificationActionTitle: "InOut",
        WFNotificationActionBody: token("Nie zapisano płatności. Odpowiedź: ", { Type: "ActionOutput", OutputUUID: U.post, OutputName: "Contents of URL" }),
      },
    },
    { WFWorkflowActionIdentifier: "is.workflow.actions.conditional", WFWorkflowActionParameters: { GroupingIdentifier: U.ifGroup, WFControlFlowMode: 2 } },
  ];
  return {
    WFWorkflowMinimumClientVersion: 900,
    WFWorkflowMinimumClientVersionString: "900",
    WFWorkflowClientVersion: "4528.0.4.3",
    WFWorkflowHasShortcutInputVariables: true,
    WFWorkflowIcon: { WFWorkflowIconStartColor: 4282601983, WFWorkflowIconGlyphNumber: 59511 },
    WFWorkflowTypes: [],
    WFQuickActionSurfaces: [],
    WFWorkflowInputContentItemClasses: ["WFStringContentItem", "WFNumberContentItem", "WFDateContentItem", "WFGenericFileContentItem"],
    WFWorkflowOutputContentItemClasses: [],
    WFWorkflowHasOutputFallback: false,
    WFWorkflowImportQuestions: [
      { ActionIndex: 0, Category: "Parameter", ParameterKey: "WFTextActionText", DefaultValue: origin, Text: "Adres InOut, np. https://inout.twojadomena.pl (bez / na końcu)" },
      { ActionIndex: 1, Category: "Parameter", ParameterKey: "WFTextActionText", DefaultValue: "dev_WKLEJ_TOKEN", Text: "Token urządzenia z InOut (Ustawienia → Skróty iOS)" },
    ],
    WFWorkflowActions: actions,
    // iOS 27+ keeps automations inside the shortcut: importing adds "when I tap a payment card", switched off.
    // Older iOS ignores this and the owner adds the Wallet automation by hand. The merchant types are the
    // ones CashJot ships (every category except Transport, so transit gantry taps do not fire).
    WFWorkflowTriggers: [
      {
        WFTriggerIdentifier: "WFWalletTransactionTrigger",
        WFTriggerUUID: "6E7A3B1C-0D5F-4C1E-9A11-3C2B7F00A010",
        WFTriggerSerializedParameters: { WFWalletMerchantTypes: [1, 2, 3, 4, 5, 6].map((merchantType) => ({ merchantType })) },
      },
    ],
  };
}

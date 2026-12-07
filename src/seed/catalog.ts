import { CATEGORY_CODES, CATEGORY_META, PINNED_SKUS, type CategoryCode } from "../contracts/constants";

export type Random = () => number;
export const between = (random: Random, min: number, max: number) =>
  min + Math.floor(random() * (max - min + 1));

const suppliers = [
  ["Nordic Cast Foundry", "Poland", "Net 30", "medium", 21],
  ["Pacific Hearth Mfg", "Mexico", "Net 30", "high", 11],
  ["Shenzhen Thermal Tech", "China", "Net 60", "watch", 39],
  ["Aegean Loom Textiles", "Portugal", "Net 45", "medium", 24],
  ["Great Lakes Cotton Mills", "United States", "Net 30", "high", 13],
  ["Midwest Polymer Works", "United States", "Net 30", "high", 15],
  ["Delta Mold & Storage", "Vietnam", "Net 60", "watch", 33],
  ["Sierra Housewares", "Mexico", "Net 45", "high", 14],
  ["Kyoto Kiln Collective", "Japan", "Net 45", "medium", 29],
  ["Atlantic Glass Studios", "Portugal", "Net 45", "medium", 24],
  ["Baja Assembly Partners", "Mexico", "Net 30", "high", 12],
  ["Cascadia Timber & Light", "United States", "Net 30", "high", 15],
  ["Mekong Outdoor Works", "Vietnam", "Net 60", "watch", 37],
  ["Lakeshore Metalcraft", "Canada", "Net 30", "high", 15],
  ["Denizli Home Weavers", "Türkiye", "Net 45", "medium", 29],
] as const;

export const SUPPLIER_CATALOG = suppliers.map(([name, country, terms, tier, leadDays], index) => ({
  code: `SUP-${String(index + 1).padStart(2, "0")}`, name, country, terms, tier, leadDays,
}));
export type Supplier = (typeof SUPPLIER_CATALOG)[number];

const catalog = {
  kitchen_cookware: {
    code: "KIT", suppliers: [1, 2, 8, 14],
    items: ["Cast-Iron Grill Pan", "Stainless Sauté Pan", "Carbon Steel Wok", "Ceramic Stockpot",
      "Silicone Utensil Set", "Maple Cutting Board", "Tri-Ply Skillet", "Stovetop Griddle"],
    variants: ["Compact", "Classic", "Family", "Professional", "Limited Edition"],
    costs: [1350, 3600],
  },
  bath_linens: {
    code: "BTH", suppliers: [4, 5, 15],
    items: ["Ribbed Bath Towel Duo", "Cotton Bath Mat", "Hammam Towel Pair", "Spa Hand Towel Set",
      "Waffle Bathrobe", "Jacquard Shower Curtain", "Organic Washcloth Set"],
    variants: ["Ivory", "Sand", "Mist", "Charcoal", "Eucalyptus"],
    costs: [850, 2750],
  },
  home_organization: {
    code: "ORG", suppliers: [6, 7, 8, 14],
    items: ["Stackable Pantry Bin", "Bamboo Drawer Divider", "Fabric Closet Cube", "Under-Bed Storage Box",
      "Modular Shelf Basket", "Sealed Cereal Keeper"],
    variants: ["Small", "Medium", "Large", "Wide", "Tall", "Twin Pack"],
    costs: [700, 2500],
  },
  small_appliances: {
    code: "APP", suppliers: [3, 11, 14, 2],
    items: ["Digital Kitchen Scale", "Compact Rice Cooker", "Variable-Speed Hand Mixer", "Conical Burr Grinder",
      "Immersion Blender", "Two-Slot Toaster", "Temperature-Control Kettle"],
    variants: ["Graphite", "Cream", "Steel", "Sage"],
    costs: [1850, 5200],
  },
  tableware_dining: {
    code: "DIN", suppliers: [9, 10, 8, 1],
    items: ["Stoneware Dinner Plate Set", "Stacking Pasta Bowl Duo", "Hand-Glazed Mug Set", "Stemless Glass Set",
      "Porcelain Serving Platter", "Ribbed Water Carafe", "Patterned Salad Bowl"],
    variants: ["Chalk", "Indigo", "Clay", "Olive", "Slate"],
    costs: [950, 3150],
  },
  outdoor_garden: {
    code: "OUT", suppliers: [12, 13, 14, 8],
    items: ["Self-Watering Planter", "Galvanized Watering Can", "Teak Garden Tool Set", "Solar Deck Light Set",
      "Elevated Herb Box", "Weatherproof Seat Cushion", "Copper Bird Feeder"],
    variants: ["Natural", "Fern", "Smoke", "Terracotta"],
    costs: [950, 3650],
  },
} satisfies Record<CategoryCode, { code: string; suppliers: number[]; items: string[]; variants: string[]; costs: [number, number] }>;

const pinned = {
  kitchen_cookware: {
    sku: PINNED_SKUS.dtcHero, name: "Enameled Dutch Oven 5.5 Qt — Terracotta",
    description: "Heavy-gauge enameled cast iron Dutch oven with a self-basting lid.",
    standardCostCents: 3400, supplierNumbers: [1, 2], retailDaily: 10, dtcDaily: 58, coverDays: 8,
  },
  bath_linens: {
    sku: PINNED_SKUS.latePartialPo, name: "Organic Waffle Bath Sheet Set (4-Pack)",
    description: "Four oversized waffle-weave bath sheets in organic cotton.",
    standardCostCents: 2150, supplierNumbers: [4, 5], retailDaily: 24, dtcDaily: 16, coverDays: 12,
  },
  home_organization: {
    sku: PINNED_SKUS.retailSpike, name: "Modular Pantry Canister Set (10-Piece)",
    description: "Interlocking airtight pantry canisters sized for major retail shelf programs.",
    standardCostCents: 1180, supplierNumbers: [6, 7], retailDaily: 79, dtcDaily: 6, coverDays: 16,
  },
  small_appliances: {
    sku: PINNED_SKUS.moqTradeoff, name: "Precision Gooseneck Electric Kettle 0.9L",
    description: "Variable-temperature electric kettle with a precision pour spout.",
    standardCostCents: 2650, supplierNumbers: [3, 11], retailDaily: 22, dtcDaily: 13, coverDays: 15,
  },
  tableware_dining: {
    sku: PINNED_SKUS.excessCash, name: "Ceramic Pour-Over Carafe — Sage",
    description: "Slow-selling glazed ceramic carafe from the spring tabletop collection.",
    standardCostCents: 1600, supplierNumbers: [9, 10], retailDaily: 6, dtcDaily: 3, coverDays: 0,
  },
  outdoor_garden: {
    sku: PINNED_SKUS.healthyControl, name: "Cedar Solar Pathway Lantern (2-Pack)",
    description: "Weather-resistant cedar path lights with replaceable rechargeable batteries.",
    standardCostCents: 1850, supplierNumbers: [12, 14], retailDaily: 11, dtcDaily: 12, coverDays: 52,
  },
};

export type StockProfile = "risk" | "excess" | "overdue" | "baseline";

export interface CatalogProduct {
  sku: string;
  name: string;
  description: string;
  standardCostCents: number;
  supplierNumbers: number[];
  retailDaily: number;
  dtcDaily: number;
  coverDays: number;
  category: CategoryCode;
  isPinnedScenario: boolean;
  profile: StockProfile;
  profileIndex: number;
}

export function buildCatalog(random: Random): CatalogProduct[] {
  const ordinaryCount = CATEGORY_CODES.reduce((count, category) => count + CATEGORY_META[category].targetSkuCount - 1, 0);
  const profileOrder = Array.from({ length: ordinaryCount }, (_, index) => index);
  for (let index = profileOrder.length - 1; index > 0; index--) {
    const swap = between(random, 0, index);
    [profileOrder[index], profileOrder[swap]] = [profileOrder[swap]!, profileOrder[index]!];
  }

  let ordinaryIndex = 0;
  return CATEGORY_CODES.flatMap((category): CatalogProduct[] => {
    const group = catalog[category];
    return [
      { ...pinned[category], category, isPinnedScenario: true, profile: "baseline", profileIndex: -1 },
      ...Array.from({ length: CATEGORY_META[category].targetSkuCount - 1 }, (_, index): CatalogProduct => {
        const profileIndex = profileOrder[ordinaryIndex++]!;
        const profile = profileIndex < 17 ? "risk" : profileIndex >= 20 && profileIndex < 46 ? "excess"
          : profileIndex >= 46 && profileIndex < 59 ? "overdue" : "baseline";
        const coverDays: Record<StockProfile, [number, number]> = {
          risk: [12, 24],
          excess: [128, 154],
          overdue: profileIndex % 3 === 0 ? [32, 38] : [23, 30],
          baseline: [58, 68],
        };
        const item = group.items[index % group.items.length]!;
        const variant = group.variants[Math.floor(index / group.items.length)]!;
        const source = index % group.suppliers.length;
        return {
          sku: `SKU-${group.code}-${String(index + 1).padStart(3, "0")}`,
          name: `${item} — ${variant}`,
          description: `${variant} edition of the ${item.toLowerCase()} in Meridian’s ${CATEGORY_META[category].shortLabel.toLowerCase()} range.`,
          standardCostCents: between(random, ...group.costs),
          supplierNumbers: Array.from({ length: index % 4 === 0 ? 3 : 2 },
            (_, offset) => group.suppliers[(source + offset) % group.suppliers.length]!),
          retailDaily: between(random, 6, 48),
          dtcDaily: between(random, 2, 22),
          coverDays: between(random, ...coverDays[profile]),
          category, isPinnedScenario: false, profile, profileIndex,
        };
      }),
    ];
  });
}

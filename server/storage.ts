import { currentMetaSender } from './meta-sender-context';
import type { TeamDateType } from "@shared/team-period";
import { CARRIER_REFUSAL_CODES } from "@shared/carrier-refusal";
import { assertSenditShipmentTransition } from "@shared/sendit-status";
import { resolveStockSkuItems, linkStockSkuItems } from "./services/stock-sku-resolution";
import { db } from "./db";
import { 
  users, stores, products, productVariants, orders, orderItems, adSpendTracking, adSpend, storeIntegrations, integrationLogs, adCampaignProductMap,
  subscriptions, customers, agentProducts, storeAgentSettings, orderFollowUpLogs, orderDeletionBatches, stockLogs, stockMovements, payments, emailVerificationCodes,
  carrierAccounts, carrierCities, metaAdSpend, ameexCities, expressCoursierCities, ozonExpressCities, vitipsCities, waselexCities, nearyaRegions, carrierCityPricing,
  pushSubscriptions, aiLogs, aiConversations,
  type User, type Store, type Product, type ProductVariant, type ProductWithVariants, type Order, type OrderItem, type OrderWithDetails,
  type InsertUser, type InsertStore, type InsertProduct, type InsertProductVariant, type InsertOrder, type InsertOrderItem,
  type AdSpendEntry, type InsertAdSpend, type AdSpendNewEntry, type InsertAdSpendNew,
  type CarrierAccount, type InsertCarrierAccount,
  type StoreIntegration, type InsertIntegration, type IntegrationLog, type InsertIntegrationLog,
  type Subscription, type InsertSubscription, type Customer, type InsertCustomer,
  type AgentProduct,
  type StoreAgentSetting, type InsertStoreAgentSetting,
  type OrderFollowUpLog, type InsertOrderFollowUpLog, type AiLog,
  type StockLog,
  type Payment, type InsertPayment,
  csvProfitReports, type CsvProfitReport, type InsertCsvProfitReport,
  type PushSubscription, type InsertPushSubscription,
} from "@shared/schema";
import { getBillingPeriod, type BillingPeriod } from "@shared/billing";
import { DELIVERED_STATUSES, isConfirmedCumulative, isDeliveredStatus, NOT_CONFIRMED_STATUSES_ARRAY, SHIPPED_STATUS_SET } from "@shared/order-status-sets";
import { eq, desc, and, sql, count, ne, like, ilike, notLike, gte, lte, lt, inArray, notInArray, or, isNull } from "drizzle-orm";
import { alias as aliasedTable } from "drizzle-orm/pg-core";
import { matchCityId, normalizeCityKey, resolveCityAlias } from "./services/city-aliases";
import { calculateAgentCompensation, variableCommissionCostCents } from "./services/agent-compensation";
import { moroccoDayStart, moroccoDayEnd } from "@shared/morocco-time";
import { casablancaToday } from "./utils/casablanca-time";

export type OrderDeletionUndoState =
  | { available: false }
  | {
      available: true;
      batchId: number;
      orderCount: number;
      deletedAt: Date;
      orderNumbers: string[];
    };

type OrderDeletionSnapshot = {
  version: 2;
  orders: Order[];
  items: OrderItem[];
  followUpLogs: OrderFollowUpLog[];
  aiLogs: AiLog[];
  aiConversationLinks: { id: number; orderId: number }[];
  stockLogLinks: { id: number; orderId: number }[];
  stockMovementLinks: { id: number; orderId: number }[];
  deletionStockMovementIds: number[];
};

export interface IStorage {
  getStore(id: number): Promise<Store | undefined>;
  createStore(store: InsertStore): Promise<Store>;

  /* ── Email verification ───────────────────────────────────── */
  createVerificationCode(userId: number, code: string, expiresAt: Date): Promise<void>;
  getVerificationCode(userId: number): Promise<{ code: string; expiresAt: Date } | null>;
  deleteVerificationCode(userId: number): Promise<void>;

  getUserById(id: number): Promise<User | undefined>;
  getUser(id: number): Promise<User | undefined>;
  getUserByEmail(email: string): Promise<User | undefined>;
  getUsersByStore(storeId: number): Promise<User[]>;
  createUser(user: InsertUser): Promise<User>;
  getMediaBuyerByCode(storeId: number, code: string): Promise<User | undefined>;
  getMediaBuyerStats(storeId: number, mediaBuyerId: number, platform?: string): Promise<any>;
  getMediaBuyersSummary(storeId: number, dateFrom?: string, dateTo?: string): Promise<any[]>;
  getOrdersByMediaBuyer(storeId: number, mediaBuyerId: number): Promise<any[]>;
  
  getProductsByStore(storeId: number): Promise<Product[]>;
  getProduct(id: number): Promise<Product | undefined>;
  createProduct(product: InsertProduct): Promise<Product>;
  getOrCreateProductByName(storeId: number, opts: { name: string; sku?: string | null; sellingPrice?: number }): Promise<Product>;
  updateProductStock(id: number, stockDelta: number): Promise<Product | undefined>;
  decrementStockForOrder(orderId: number, storeId: number, movementType?: 'shipped' | 'delivered'): Promise<void>;
  
  getOrdersByStore(storeId: number, status?: string, limit?: number, offset?: number): Promise<OrderWithDetails[]>;
  getStatsOrdersByStore(storeId: number, filters: {
    city?: string; agentId?: number; source?: string; shippingProvider?: string;
    utmSource?: string; utmCampaign?: string; magasinId?: number;
  }): Promise<OrderWithDetails[]>;
  getOrdersSince(storeId: number, since: Date): Promise<Order[]>;
  getCarrierOrdersForSync(storeId: number, provider: string): Promise<Order[]>;
  getOrdersByAgent(agentId: number): Promise<OrderWithDetails[]>;
  getOrdersByPhone(storeId: number, phone: string): Promise<OrderWithDetails[]>;
  getActiveOrdersByPhone(storeId: number, phone: string): Promise<Order[]>;
  getOrder(id: number): Promise<OrderWithDetails | undefined>;
  getFilteredOrders(storeId: number, filters: {
    status?: string; agentId?: number; city?: string; source?: string;
    utmSource?: string; utmCampaign?: string; magasinId?: number;
    productId?: number;
    dateFrom?: string; dateTo?: string; dateType?: string; search?: string; page?: number; limit?: number;
  }, agentOnly?: number | number[], mediaBuyerOnly?: number): Promise<{ orders: OrderWithDetails[]; total: number }>;
  bulkAssignOrders(orderIds: number[], agentId: number, storeId: number): Promise<number>;
  bulkShipOrders(orderIds: number[], storeId: number): Promise<Order[]>;
  getOrdersByIds(orderIds: number[], storeId: number): Promise<Order[]>;
  deleteOrder(id: number, storeId: number, deletedBy: number): Promise<void>;
  bulkDeleteOrders(ids: number[], storeId: number, deletedBy: number): Promise<number>;
  getLatestOrderDeletion(storeId: number): Promise<OrderDeletionUndoState>;
  getOrderDeletionHistory(storeId: number): Promise<any[]>;
  restoreLatestOrderDeletion(storeId: number, restoredBy: number, expectedBatchId: number): Promise<{ restored: number; orderIds: number[] }>;
  createOrder(order: InsertOrder, items: InsertOrderItem[]): Promise<Order>;
  updateOrderStatus(id: number, status: string, actorId?: number | null): Promise<Order | undefined>;
  assignOrder(id: number, agentId: number | null): Promise<Order | undefined>;

  getAdSpend(storeId: number, date?: string): Promise<AdSpendEntry[]>;
  upsertAdSpend(entry: InsertAdSpend): Promise<AdSpendEntry>;

  getOrGenerateWebhookKey(storeId: number): Promise<string>;
  getStoreByWebhookKey(key: string): Promise<Store | undefined>;

  // ── Carrier Accounts (multi-account) ─────────────────────────────
  getCarrierAccounts(storeId: number, carrierName?: string): Promise<CarrierAccount[]>;
  getCarrierAccount(id: number): Promise<CarrierAccount | undefined>;
  createCarrierAccount(data: InsertCarrierAccount): Promise<CarrierAccount>;
  updateCarrierAccount(id: number, data: Partial<InsertCarrierAccount>): Promise<CarrierAccount | undefined>;
  deleteCarrierAccount(id: number): Promise<void>;
  getCarrierCities(storeId: number, carrierName: string): Promise<string[]>;
  upsertCarrierCities(storeId: number, carrierName: string, accountId: number | null, cities: string[]): Promise<void>;
  upsertAmeexCities(storeId: number, cities: { externalId: string; name: string; nameNorm: string }[]): Promise<void>;
  getAmeexCityId(storeId: number, cityName: string): Promise<string | null>;
  upsertExpressCoursierCities(storeId: number, cities: { externalId: string; name: string; nameNorm: string }[]): Promise<void>;
  resolveExpressCoursierCityId(storeId: number, cityName: string): Promise<string | null>;
  upsertOzonExpressCities(storeId: number, cities: { externalId: string; name: string; nameNorm: string }[]): Promise<void>;
  resolveOzonExpressCityId(storeId: number, cityName: string): Promise<string | null>;
  upsertVitipsCities(storeId: number, cities: { externalId: string; name: string; nameNorm: string }[]): Promise<void>;
  getVitipsCityAbbr(storeId: number, cityName: string): Promise<string | null>;
  getAccountForShipping(storeId: number, provider: string, city?: string): Promise<{
    id?: number;
    settings?: Record<string, any>;
    apiKey: string;
    apiSecret?: string;
    apiUrl?: string;
    carrierStoreName?: string;
    digylogStoreName?: string;
    digylogNetworkId?: number;
  } | null>;

  getIntegrationsByStore(storeId: number, type?: string): Promise<StoreIntegration[]>;
  getAllActiveIntegrationsByProvider(provider: string): Promise<StoreIntegration[]>;
  getIntegration(id: number): Promise<StoreIntegration | undefined>;
  getIntegrationByProvider(storeId: number, provider: string, magasinId?: number): Promise<StoreIntegration | undefined>;
  getIntegrationByWebhookKey(webhookKey: string): Promise<StoreIntegration | undefined>;
  getIntegrationsByProvider(provider: string, storeIds: number[]): Promise<StoreIntegration[]>;
  incrementIntegrationOrdersCount(id: number): Promise<void>;
  createIntegration(data: InsertIntegration): Promise<StoreIntegration>;
  updateIntegration(id: number, data: Partial<InsertIntegration>): Promise<StoreIntegration | undefined>;
  deleteIntegration(id: number): Promise<void>;

  getIntegrationLogs(storeId: number, limit?: number): Promise<IntegrationLog[]>;
  createIntegrationLog(data: InsertIntegrationLog): Promise<IntegrationLog>;

  updateOrderShipping(orderId: number, trackingNumber: string, labelLink: string | null, shippingProvider: string): Promise<Order | undefined>;
  getOrderByNumber(storeId: number, orderNumber: string): Promise<Order | undefined>;
  getOrderByTrackingNumber(storeId: number, trackingNumber: string): Promise<Order | undefined>;
  getOrderByTrackingNumberAnyStore(trackingNumber: string): Promise<Order | undefined>;
  getOrderByOrderNumberAnyStore(orderNumber: string): Promise<Order | undefined>;
  getOrdersForFeeBackfill(storeId: number, provider: string): Promise<Order[]>;
  getOzonOrdersToReconcile(storeId: number): Promise<Order[]>;
  getAllCarrierAccountsByProvider(provider: string): Promise<CarrierAccount[]>;
  updateOrder(id: number, data: Partial<InsertOrder>): Promise<Order | undefined>;
  updateProduct(id: number, data: Partial<InsertProduct>): Promise<Product | undefined>;
  deleteProduct(id: number): Promise<void>;
  archiveProduct(id: number): Promise<void>;
  getProductUsage(storeId: number, productId: number): Promise<{ ordersCount: number; deliveredCount: number; inStockOrders: number; totalRevenue: number }>;
  bulkDeleteProducts(storeId: number, productIds: number[], force: boolean): Promise<{ deleted: number; archived: number; skipped: number; errors: any[] }>;
  getProductsWithoutOrders(storeId: number): Promise<any[]>;
  getDuplicateProducts(storeId: number): Promise<any[]>;
  getDuplicateProductGroups(storeId: number): Promise<any[]>;
  mergeDuplicateProducts(storeId: number, keepId: number, mergeIds: number[]): Promise<{ itemsMoved: number; movementsMoved: number; variantsMoved: number; newStock: number }>;
  getArchivedProducts(storeId: number): Promise<any[]>;
  getProductsWithVariants(storeId: number): Promise<ProductWithVariants[]>;
  getCsvProfitReports(storeId: number): Promise<CsvProfitReport[]>;
  getCsvProfitReport(id: number, storeId: number): Promise<CsvProfitReport | undefined>;
  createCsvProfitReport(data: InsertCsvProfitReport): Promise<CsvProfitReport>;
  updateCsvProfitReport(id: number, storeId: number, data: Partial<InsertCsvProfitReport>): Promise<CsvProfitReport | undefined>;
  deleteCsvProfitReport(id: number, storeId: number): Promise<void>;
  createProductWithVariants(product: InsertProduct, variants: InsertProductVariant[]): Promise<ProductWithVariants>;
  getVariantsByProduct(productId: number): Promise<ProductVariant[]>;
  getMarketplaceProductsAdmin(): Promise<Product[]>;
  getMarketplaceProductsFull(): Promise<(Product & { variants: ProductVariant[] })[]>;
  getInventoryStats(storeId: number): Promise<any>;
  updateUser(id: number, data: { username?: string; email?: string; phone?: string | null; paymentType?: string; paymentAmount?: number; distributionMethod?: string; isActive?: number; isEmailVerified?: number; buyerCode?: string | null; password?: string }): Promise<User | undefined>;
  deleteUser(id: number): Promise<void>;

  getCustomersByStore(storeId: number): Promise<Customer[]>;
  getClientsWithStats(storeId: number, options?: { magasinId?: number | null }): Promise<any[]>;
  getLoyalClientsWithDeliveries(storeId: number, options?: { magasinId?: number | null }): Promise<any[]>;
  getLoyalClients(storeId: number, options?: { magasinId?: number | null }): Promise<any[]>;
  getOrCreateCustomer(storeId: number, name: string, phone: string, address?: string | null, city?: string | null): Promise<Customer>;
  updateCustomerStats(customerId: number, orderTotal: number): Promise<void>;
  syncCustomerOnDelivery(storeId: number, order: { customerName: string; customerPhone: string; customerAddress?: string | null; customerCity?: string | null; totalPrice: number }): Promise<void>;
  migrateCustomersFromDeliveredOrders(storeId: number): Promise<number>;

  getSubscription(storeId: number): Promise<Subscription | undefined>;
  createSubscription(data: InsertSubscription): Promise<Subscription>;
  updateSubscription(id: number, data: Partial<InsertSubscription>): Promise<Subscription | undefined>;
  incrementMonthlyOrders(storeId: number): Promise<void>;
  resetMonthlyOrders(storeId: number): Promise<void>;
  checkOrderLimit(storeId: number): Promise<{ allowed: boolean; current: number; limit: number; plan: string; isBlocked: boolean }>;
  checkPaywall(storeId: number): Promise<{ isExpired: boolean; isLimitReached: boolean; isBlocked: boolean; reason: 'expired' | 'limit' | null; current: number; limit: number; plan: string }>;

  getAgentPerformance(storeId: number, options?: { magasinId?: number | null; date?: string; dateFrom?: string; dateTo?: string }): Promise<{ agentId: number; total: number; confirmed: number; delivered: number; cancelled: number; avgResponseMinutes: number | null }[]>;
  getAgentComparisonByProduct(storeId: number): Promise<{ productId: number; productName: string; agentId: number; total: number; confirmed: number }[]>;
  // Like getAgentPerformance but groups by `assigned_to_id` over a date range
  // of `created_at`. Powers the Dashboard's "Performance de l'Équipe" panel
  // where the question is "out of all orders ASSIGNED to this agent in the
  // window, how many are confirmed/delivered?" — not "what did they touch today".
  getAgentPerformanceByAssignment(storeId: number, options?: { magasinId?: number | null; dateFrom?: string | null; dateTo?: string | null; dateType?: TeamDateType }): Promise<{ agentId: number; total: number; confirmed: number; delivered: number; cancelled: number }[]>;

  getAgentProducts(agentId: number): Promise<AgentProduct[]>;
  setAgentProducts(agentId: number, storeId: number, productIds: number[]): Promise<AgentProduct[]>;
  getNextAgent(storeId: number, magasinId: number | null, productId?: number, customerCity?: string): Promise<number | null>;

  getStoreAgentSettings(storeId: number, magasinId?: number | null): Promise<StoreAgentSetting[]>;
  getAgentStoreSetting(agentId: number, storeId: number, magasinId?: number | null): Promise<StoreAgentSetting | undefined>;
  upsertStoreAgentSetting(agentId: number, storeId: number, magasinId: number | null, data: { roleInStore?: string; isTeamLead?: number; leadPercentage?: number; allowedProductIds?: string; allowedRegions?: string; commissionRate?: number }): Promise<StoreAgentSetting>;
  getAgentMagasinSettings(agentId: number, storeId: number): Promise<StoreAgentSetting[]>;

  getOrderFollowUpLogs(orderId: number): Promise<OrderFollowUpLog[]>;
  createOrderFollowUpLog(data: InsertOrderFollowUpLog): Promise<OrderFollowUpLog>;

  addOrderItem(data: { orderId: number; productId?: number | null; rawProductName?: string; sku?: string; variantInfo?: string; quantity: number; price: number }): Promise<OrderItem>;
  updateOrderItem(id: number, data: { quantity?: number; price?: number; rawProductName?: string; sku?: string; variantInfo?: string }): Promise<OrderItem | undefined>;
  deleteOrderItem(id: number): Promise<void>;

  getAgentPermissions(agentId: number): Promise<Record<string, boolean>>;
  updateAgentPermissions(agentId: number, permissions: Record<string, boolean>): Promise<void>;
  getAgentWallet(agentId: number, storeId: number, opts?: { dateFrom?: string; dateTo?: string; dateRange?: string }): Promise<{
    totalEarned: number; deliveredThisMonth: number; deliveredTotal: number; commissionRate: number;
    paymentType: "fixed" | "commission"; paymentAmount: number; monthsCount: number; periodLabel: string;
  }>;
  getCommissionsSummary(storeId: number): Promise<{
    agentId: number; agentName: string; paymentType: "fixed" | "commission";
    paymentAmount: number; monthsCount: number; commissionRate: number;
    deliveredTotal: number; totalOwed: number;
  }[]>;

  getStoresByOwner(userId: number): Promise<Store[]>;
  updateStore(id: number, data: Partial<InsertStore>): Promise<Store | undefined>;
  deleteStore(id: number): Promise<void>;
  bumpDistributionEpoch(magasinId: number): Promise<void>;
  resetDistribution(magasinId: number): Promise<void>;

  createAdSpendEntry(data: InsertAdSpendNew & { userId?: number | null }): Promise<AdSpendNewEntry>;
  getAdSpendEntries(storeId: number, opts?: { productId?: number | null; source?: string; dateFrom?: string; dateTo?: string; userId?: number | null; allUsers?: boolean; magasinId?: number | null }): Promise<(AdSpendNewEntry & { productName?: string; userName?: string; magasinName?: string | null })[]>;
  deleteAdSpendNew(id: number, storeId: number, userId?: number): Promise<void>;
  updateAdSpendEntry(id: number, storeId: number, userId: number | undefined, fields: { date?: string; source?: string; amount?: number; productId?: number | null }): Promise<AdSpendNewEntry | undefined>;
  getCampaignMap(storeId: number): Promise<Record<string, number>>;
  upsertCampaignMap(storeId: number, campaignName: string, productId: number): Promise<void>;
  getAdSpendNewTotal(storeId: number, dateFrom?: string, dateTo?: string): Promise<number>;

  getMediaBuyerAdSpend(storeId: number, mediaBuyerId: number, dateFrom?: string, dateTo?: string): Promise<AdSpendEntry[]>;
  upsertMediaBuyerAdSpend(entry: InsertAdSpend & { mediaBuyerId: number }): Promise<AdSpendEntry>;
  deleteAdSpendEntry(id: number, storeId: number): Promise<void>;
  getAdminAdSpendList(storeId: number, dateFrom?: string, dateTo?: string): Promise<any[]>;
  getAdminProfitSummary(storeId: number, dateFrom?: string, dateTo?: string, productId?: number, mediaBuyerIdFilter?: number, magasinId?: number, source?: string): Promise<{
    revenue: number; productCost: number; shippingCost: number; packagingCost: number;
    agentCommissions: number; adSpend: number; netProfit: number;
    byBuyer: { buyerId: number; buyerName: string; adSpend: number; revenue: number; netProfit: number }[];
    byAgent: {
      agentId: number; agentName: string; paymentType: "fixed" | "commission";
      paymentAmount: number; commissionRate: number; deliveredCount: number;
      monthsCount: number; totalCommission: number;
    }[];
    ordersCount: number;
  }>;
  getMediaBuyerProfit(storeId: number, mediaBuyerId: number, dateFrom?: string, dateTo?: string, magasinId?: number): Promise<{
    revenue: number; productCost: number; shippingCost: number; packagingCost: number;
    agentCommissions: number; adSpend: number; netProfit: number; roi: number; deliveredCount: number; totalLeads: number;
  }>;
  getTeamProfitSummary(storeId: number, dateFrom?: string, dateTo?: string, productId?: number, mediaBuyerIdFilter?: number, magasinId?: number, source?: string): Promise<{
    rows: { userId: number; userName: string; role: string; totalLeads: number; deliveredCount: number; revenue: number; productCost: number; shippingCost: number; packagingCost: number; agentCommissions: number; adSpend: number; totalCosts: number; netProfit: number; }[];
  }>;

  getAllStores(): Promise<any[]>;
  getGlobalStats(): Promise<{ totalStores: number; activeStores: number; totalRevenue: number; mrr: number; totalOrders: number; expiringCount: number }>;
  toggleStoreActive(storeId: number, isActive: number): Promise<void>;
  changePlan(storeId: number, plan: string, monthlyLimit: number, pricePerMonth: number, planStartDate?: Date | null, planExpiryDate?: Date | null): Promise<void>;
  resetMonthlyOrders(storeId: number): Promise<void>;

  createPayment(data: InsertPayment): Promise<Payment>;
  getPayments(): Promise<Payment[]>;
  getPaymentsByStore(storeId: number): Promise<Payment[]>;
  approvePayment(id: number): Promise<void>;
  rejectPayment(id: number, notes?: string): Promise<void>;

  // AI Conversations
  getAiConversations(storeId: number): Promise<import("@shared/schema").AiConversation[]>;
  getAiConversation(id: number): Promise<import("@shared/schema").AiConversation | undefined>;
  getActiveAiConversationByPhone(storeId: number, phone: string): Promise<import("@shared/schema").AiConversation | undefined>;
  getActiveAiConversationByJid(jid: string): Promise<import("@shared/schema").AiConversation | null>;
  updateConversationJid(id: number, jid: string): Promise<void>;
  createAiConversation(data: import("@shared/schema").InsertAiConversation): Promise<import("@shared/schema").AiConversation>;
  updateAiConversationStatus(id: number, status: string): Promise<void>;
  updateConversationConfirmedAt(id: number, ts: Date): Promise<void>;
  updateAiConversationLastMessage(id: number, message: string): Promise<void>;
  setConversationManual(id: number, isManual: number): Promise<void>;

  // Automation
  getMarketingCampaigns(storeId: number): Promise<import("@shared/schema").MarketingCampaign[]>;
  createMarketingCampaign(data: import("@shared/schema").InsertMarketingCampaign): Promise<import("@shared/schema").MarketingCampaign>;
  updateCampaignSent(id: number, totalSent: number, status: string): Promise<void>;
  updateCampaignProgress(id: number, totalSent: number, totalFailed: number, status: string): Promise<void>;
  getAiLogs(storeId: number, orderId?: number, convId?: number): Promise<import("@shared/schema").AiLog[]>;
  createAiLog(data: import("@shared/schema").InsertAiLog): Promise<import("@shared/schema").AiLog>;
  // Lead management
  getConnectedStoreIds(): Promise<number[]>;
  phoneHasOrdersInStore(storeId: number, phone: string): Promise<boolean>;
  updateLeadFields(convId: number, data: { leadStage?: string; leadName?: string; leadCity?: string; leadAddress?: string; leadProductId?: number | null; leadProductName?: string; leadPrice?: number; leadQuantity?: number; createdOrderId?: number }): Promise<void>;
  createOrderFromLead(data: { storeId: number; customerName: string; customerPhone: string; customerCity: string; customerAddress: string; productId: number | null; productName: string; price: number; quantity?: number }): Promise<import("@shared/schema").Order>;
  createOrderFromCarrier(params: { storeId: number; magasinId?: number | null; provider: string; trackingNumber: string; customerName: string; customerPhone: string; customerAddress?: string; customerCity?: string; totalPrice?: number; shippingCost?: number; status?: string; rawStatus?: string; productName?: string; }): Promise<import("@shared/schema").Order>;
  getWhatsappSession(storeId: number): Promise<import("@shared/schema").WhatsappSession | undefined>;
  upsertWhatsappSession(storeId: number, data: { status?: string; phone?: string | null; qrCode?: string | null }): Promise<import("@shared/schema").WhatsappSession>;
  getAiSettings(storeId: number): Promise<import("@shared/schema").AiSetting | undefined>;
  upsertAiSettings(storeId: number, data: { scopeMode?: string; enabled?: number; systemPrompt?: string | null; enabledProductIds?: number[]; openaiApiKey?: string | null; openrouterApiKey?: string | null; aiModel?: string | null; greenApiInstanceId?: string | null; greenApiApiToken?: string | null }): Promise<import("@shared/schema").AiSetting>;
  updateConversationNeedsAttention(id: number, val: number): Promise<void>;
  updateConversationStep(id: number, step: number, data?: { city?: string; variant?: string }): Promise<void>;

  // Recovery
  getRecoverySettings(storeId: number): Promise<import("@shared/schema").RecoverySetting | undefined>;
  upsertRecoverySettings(storeId: number, data: { enabled?: number; waitMinutes?: number }): Promise<import("@shared/schema").RecoverySetting>;
  getAbandonedLeadsForRecovery(storeId: number, waitMinutes: number): Promise<any[]>;
  getRecoveryStats(storeId: number): Promise<{ total: number; recovered: number; revenueRecovered: number }>;
  getAllStoresWithRecoveryEnabled(): Promise<import("@shared/schema").RecoverySetting[]>;

  // ── Landing Pages ──────────────────────────────────────────────────────────
  getLandingPages(storeId: number): Promise<import("@shared/schema").LandingPage[]>;
  getLandingPage(id: number, storeId: number): Promise<import("@shared/schema").LandingPage | undefined>;
  getLandingPageBySlug(slug: string): Promise<import("@shared/schema").LandingPage | undefined>;
  slugExists(slug: string, excludeId?: number): Promise<boolean>;
  createLandingPage(storeId: number, data: {
    slug: string; productName: string; priceDH: number; description?: string;
    heroImageUrl?: string; featuresImageUrl?: string; proofImageUrl?: string;
    copy?: any; theme?: string; customColor?: string;
  }): Promise<import("@shared/schema").LandingPage>;
  updateLandingPage(id: number, storeId: number, data: Partial<{
    slug: string; productName: string; priceDH: number; description: string;
    heroImageUrl: string; featuresImageUrl: string; proofImageUrl: string;
    copy: any; theme: string; customColor: string; isActive: number;
  }>): Promise<import("@shared/schema").LandingPage | undefined>;
  deleteLandingPage(id: number, storeId: number): Promise<void>;
  incrementLandingPageOrderCount(id: number): Promise<void>;

  // ── Push Notifications ──────────────────────────────────────────────────
  getPushSubscriptionsByUser(userId: number): Promise<PushSubscription[]>;
  upsertPushSubscription(data: InsertPushSubscription): Promise<PushSubscription>;
  deletePushSubscription(endpoint: string): Promise<void>;
  deletePushSubscriptionsByEndpoints(endpoints: string[]): Promise<void>;
  updateUserNotifSettings(userId: number, settings: { sound?: boolean; newOrder?: boolean; statusUpdate?: boolean; importantOnly?: boolean }): Promise<void>;
}

// Moroccan region to city keyword mapping for order assignment
const REGION_CITY_MAP: Record<string, string[]> = {
  tanger: ['tanger', 'tétouan', 'tetouan', 'al hoceima', 'hoceima', 'chefchaouen', 'larache', 'ouazzane', 'mdiq', 'fnideq'],
  oriental: ['oujda', 'nador', 'berkane', 'taourirt', 'jerada', 'guercif', 'figuig'],
  'fes-meknes': ['fès', 'fes', 'meknès', 'meknes', 'ifrane', 'taza', 'sefrou', 'boulemane', 'el hajeb'],
  rabat: ['rabat', 'salé', 'sale', 'kénitra', 'kenitra', 'skhirat', 'témara', 'temara', 'khémisset', 'khemisset'],
  'beni-mellal': ['beni mellal', 'khénifra', 'khenifra', 'azilal', 'khouribga', 'fquih ben salah', 'kasba tadla'],
  casablanca: ['casablanca', 'casa', 'settat', 'mohammedia', 'benslimane', 'el jadida', 'berrechid', 'mediouna', 'nouaceur'],
  marrakech: ['marrakech', 'marrakesh', 'safi', 'essaouira', 'chichaoua', 'al haouz', 'kelâa', 'kelaa', 'youssoufia'],
  draa: ['errachidia', 'ouarzazate', 'midelt', 'tinghir', 'zagora', 'draa'],
  souss: ['agadir', 'tiznit', 'taroudant', 'taroudante', 'chtouka', 'inezgane', 'ait melloul', 'tata'],
  guelmim: ['guelmim', 'tan-tan', 'tantan', 'sidi ifni', 'assa', 'zag'],
  laayoune: ['laâyoune', 'laayoune', 'boujdour', 'smara', 'tarfaya'],
  dakhla: ['dakhla', 'aousserd', 'oued dahab'],
};

/** True for any status that represents a physical parcel coming back
 *  (contains the word "retour", case-insensitive). Excludes refused/Annulé. */
export function isReturnStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  const normalized = status.toLowerCase().trim();
  return normalized.includes('retour') || normalized === 'returned';
}

export class DatabaseStorage implements IStorage {
  async getStore(id: number): Promise<Store | undefined> {
    const [store] = await db.select().from(stores).where(eq(stores.id, id));
    return store;
  }

  async createStore(store: InsertStore): Promise<Store> {
    const [newStore] = await db.insert(stores).values(store).returning();
    return newStore;
  }

  async getOrGenerateWebhookKey(storeId: number): Promise<string> {
    const store = await this.getStore(storeId);
    if (!store) throw new Error("Store not found");
    if (store.webhookKey) return store.webhookKey;
    // 32 bytes = 64-char hex = 256 bits of entropy. Unguessable.
    // Older stores keep their existing shorter keys until they regenerate.
    const { randomBytes } = await import('crypto');
    const key = randomBytes(32).toString('hex');
    await db.update(stores).set({ webhookKey: key }).where(eq(stores.id, storeId));
    return key;
  }

  async getStoreByWebhookKey(key: string): Promise<Store | undefined> {
    const [store] = await db.select().from(stores).where(eq(stores.webhookKey, key));
    return store;
  }

  async getUserById(id: number): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.id, id));
    return user;
  }

  async getUser(id: number): Promise<User | undefined> {
    return this.getUserById(id);
  }

  async getUserByEmail(email: string): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.email, email));
    return user;
  }

  async getUsersByStore(storeId: number): Promise<User[]> {
    return await db.select().from(users).where(eq(users.storeId, storeId));
  }

  // ── Push Notifications ────────────────────────────────────────────────────
  async getPushSubscriptionsByUser(userId: number): Promise<PushSubscription[]> {
    return await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
  }

  async upsertPushSubscription(data: InsertPushSubscription): Promise<PushSubscription> {
    const [sub] = await db
      .insert(pushSubscriptions)
      .values(data)
      .onConflictDoUpdate({
        target: pushSubscriptions.endpoint,
        set: { p256dh: data.p256dh, auth: data.auth, userAgent: data.userAgent },
      })
      .returning();
    return sub;
  }

  async deletePushSubscription(endpoint: string): Promise<void> {
    await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
  }

  async deletePushSubscriptionsByEndpoints(endpoints: string[]): Promise<void> {
    if (!endpoints.length) return;
    await db.delete(pushSubscriptions).where(inArray(pushSubscriptions.endpoint, endpoints));
  }

  async updateUserNotifSettings(
    userId: number,
    settings: { sound?: boolean; newOrder?: boolean; statusUpdate?: boolean; importantOnly?: boolean },
  ): Promise<void> {
    await db.update(users).set({ notifSettings: settings }).where(eq(users.id, userId));
  }

  async createUser(user: InsertUser): Promise<User> {
    const [newUser] = await db.insert(users).values(user).returning();
    return newUser;
  }

  /* ── Email verification ───────────────────────────────────── */
  async createVerificationCode(userId: number, code: string, expiresAt: Date): Promise<void> {
    await db.delete(emailVerificationCodes).where(eq(emailVerificationCodes.userId, userId));
    await db.insert(emailVerificationCodes).values({ userId, code, expiresAt });
  }

  async getVerificationCode(userId: number): Promise<{ code: string; expiresAt: Date } | null> {
    const [row] = await db.select().from(emailVerificationCodes).where(eq(emailVerificationCodes.userId, userId));
    if (!row) return null;
    return { code: row.code, expiresAt: row.expiresAt };
  }

  async deleteVerificationCode(userId: number): Promise<void> {
    await db.delete(emailVerificationCodes).where(eq(emailVerificationCodes.userId, userId));
  }

  async getProductsByStore(storeId: number): Promise<Product[]> {
    return await db.select().from(products).where(eq(products.storeId, storeId));
  }

  // ── TajerDrop Phase 1 : catalogue marketplace partagé ──────────────────────
  async getMarketplaceProducts(): Promise<Product[]> {
    return await db.select().from(products)
      .where(and(eq(products.isMarketplaceProduct, true), isNull(products.archivedAt)));
  }

  /** Full product list for admin — includes inactive marketplace products */
  async getMarketplaceProductsAdmin(): Promise<Product[]> {
    return await db.select().from(products)
      .where(and(eq(products.isMarketplaceProduct, true), isNull(products.archivedAt)))
      .orderBy(desc(products.createdAt));
  }

  /** Active marketplace products with full public fields for sellers */
  async getMarketplaceProductsFull(): Promise<(Product & { variants: ProductVariant[] })[]> {
    const prods = await db.select().from(products)
      .where(and(
        eq(products.isMarketplaceProduct, true),
        isNull(products.archivedAt),
        eq((products as any).marketplaceActive, true),
      ))
      .orderBy(products.name);
    return await Promise.all(prods.map(async p => {
      const variants = p.hasVariants
        ? await db.select().from(productVariants).where(eq(productVariants.productId, p.id))
        : [];
      return { ...p, variants };
    }));
  }

  async getProduct(id: number): Promise<Product | undefined> {
    const [product] = await db.select().from(products).where(eq(products.id, id));
    return product;
  }

  async createProduct(product: InsertProduct): Promise<Product> {
    console.log("[Storage.createProduct] inserting:", JSON.stringify(product));
    try {
      const [newProduct] = await db.insert(products).values(product).returning();
      console.log(`[Storage.createProduct] SUCCESS: id=${newProduct.id} name="${newProduct.name}"`);
      return newProduct;
    } catch (err: any) {
      console.error(`[Storage.createProduct] FAILED:`, err.message, err);
      throw err;
    }
  }

  // Find an existing product by case-insensitive name within a store, or create
  // a new one. Used by historical bulk import where rows carry only product names.
  async getOrCreateProductByName(
    storeId: number,
    opts: { name: string; sku?: string | null; sellingPrice?: number },
  ): Promise<Product> {
    const name = (opts.name || "").trim();
    if (!name) throw new Error("Nom du produit requis");

    const [existing] = await db.select().from(products).where(
      and(
        eq(products.storeId, storeId),
        sql`lower(${products.name}) = lower(${name})`,
      ),
    );
    if (existing) return existing;

    const generatedSku = () => `IMP-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    let sku = (opts.sku && String(opts.sku).trim()) ? String(opts.sku).trim() : generatedSku();

    // The (store_id, sku) unique index forbids reusing a SKU owned by another
    // product. If the incoming SKU is taken, fall back to a generated one —
    // the product is genuinely new (different name), so it must not steal the SKU.
    const [skuOwner] = await db.select({ id: products.id }).from(products)
      .where(and(eq(products.storeId, storeId), eq(products.sku, sku)));
    if (skuOwner) sku = generatedSku();

    try {
      const [created] = await db.insert(products).values({
        storeId,
        name,
        sku,
        stock: 0,
        costPrice: 0,
        sellingPrice: Math.max(0, Math.round(opts.sellingPrice || 0)),
      }).returning();
      return created;
    } catch (e: any) {
      // 23505 = unique violation (race with a concurrent insert): re-check by
      // name (another worker may have created the same product), else retry
      // once with a fresh generated SKU.
      if (e?.code === '23505') {
        const [byName] = await db.select().from(products).where(
          and(eq(products.storeId, storeId), sql`lower(${products.name}) = lower(${name})`),
        );
        if (byName) return byName;
        const [created] = await db.insert(products).values({
          storeId,
          name,
          sku: generatedSku(),
          stock: 0,
          costPrice: 0,
          sellingPrice: Math.max(0, Math.round(opts.sellingPrice || 0)),
        }).returning();
        return created;
      }
      throw e;
    }
  }

  async updateProductStock(id: number, stockDelta: number): Promise<Product | undefined> {
    const [product] = await db.select().from(products).where(eq(products.id, id));
    if (!product) return undefined;
    
    const [updated] = await db.update(products)
      .set({ stock: product.stock + stockDelta })
      .where(eq(products.id, id))
      .returning();
    return updated;
  }


  // Un produit marketplace TajerDrop appartient au store admin — quand il est
  // attaché à une commande d'un AUTRE store (Seller), on ne renvoie qu'un
  // sous-ensemble whitelisté (jamais SKU/référence/descriptions/settings/storeId).
  private sanitizeOrderItemProduct(product: any, orderStoreId: number | null | undefined): any {
    if (!product) return product;
    if (product.storeId === orderStoreId) return product;
    return {
      id: product.id,
      name: product.name,
      imageUrl: product.imageUrl,
      stock: product.stock,
      costPrice: product.costPrice,
      sellingPrice: product.sellingPrice,
      hasVariants: product.hasVariants,
      isMarketplaceProduct: product.isMarketplaceProduct,
    };
  }

  async decrementStockForOrder(
    orderId: number,
    storeId: number,
    movementType: 'shipped' | 'delivered' = 'shipped',
  ): Promise<void> {
    await db.transaction(async (tx) => {
      // Serialize all direct shipping/import retries for one order. A carrier
      // response can be retried, but stock may only leave once.
      await tx.execute(sql`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`);
      const [existingOutboundMovement] = await tx.select({ id: stockMovements.id })
        .from(stockMovements)
        .where(and(
          eq(stockMovements.orderId, orderId),
          inArray(stockMovements.type, ['shipped', 'delivered']),
        ))
        .limit(1);
      if (existingOutboundMovement) {
        console.info(`[STOCK-DECREMENT] Order #${orderId} already has an outbound movement — skipped`);
        return;
      }

      const items = await linkStockSkuItems(tx, orderId, storeId,
        await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId)));
      if (!items.length) return;
      const actionLabel = movementType === 'delivered' ? 'Livraison' : 'Expédition';

      for (const item of items) {
        if (!item.productId) continue;
        const qty = item.quantity || 1;

        // Try to match a variant first (by variantInfo name or SKU)
        const variants = await tx.select().from(productVariants)
          .where(eq(productVariants.productId, item.productId));

        let variantMatched = false;
        const itemSku = item.sku?.trim();
        if (variants.length > 0 && (item.variantInfo || itemSku)) {
          const variantName = (item.variantInfo || '').trim();
          const skuMatches = itemSku ? variants.filter(v => v.sku?.trim() === itemSku) : [];
          const matched = itemSku
            ? (skuMatches.length === 1 ? skuMatches[0] : undefined)
            : variants.find(v =>
            v.name === variantName ||
            v.name?.includes(variantName) ||
            (!!v.name && variantName.includes(v.name))
          );
          if (matched) {
            const newStock = Math.max(0, (matched.stock || 0) - qty);
            console.log(`[STOCK-DECREMENT] Order #${orderId} → variant "${matched.name}" (id=${matched.id}): stock ${matched.stock} → ${newStock}`);
            await tx.update(productVariants)
              .set({ stock: newStock })
              .where(eq(productVariants.id, matched.id));
            const [ownerProd] = await tx.select({ storeId: products.storeId }).from(products).where(eq(products.id, item.productId));
            const movementStoreId = ownerProd?.storeId ?? storeId;
            await tx.insert(stockLogs).values({
              storeId: movementStoreId,
              productId: item.productId,
              orderId,
              changeAmount: -qty,
              reason: `${actionLabel} commande #${orderId} (variant: ${matched.name})`,
            });
            await tx.insert(stockMovements).values({
              storeId: movementStoreId,
              productId: item.productId,
              variantId: matched.id,
              type: movementType,
              quantity: -qty,
              reason: `${actionLabel} commande #${orderId} (variant: ${matched.name})`,
              orderId,
            });
            variantMatched = true;
          }
        }

        if (!variantMatched) {
          const [product] = await tx.select().from(products).where(eq(products.id, item.productId));
          if (!product) continue;
          // A supplied variant SKU must never silently consume the parent or
          // another variant when its exact match is missing/ambiguous.
          if (itemSku && (product.sku?.trim() !== itemSku || variants.some(v => v.sku?.trim() === itemSku))) continue;
          const newStock = Math.max(0, (product.stock || 0) - qty);
          console.log(`[STOCK-DECREMENT] Order #${orderId} → product "${product.name}" (id=${product.id}): stock ${product.stock} → ${newStock}`);
          await tx.update(products)
            .set({ stock: newStock })
            .where(eq(products.id, item.productId));
          await tx.insert(stockLogs).values({
            storeId: product.storeId ?? storeId,
            productId: item.productId,
            orderId,
            changeAmount: -qty,
            reason: `${actionLabel} commande #${orderId}`,
          });
          await tx.insert(stockMovements).values({
            storeId: product.storeId ?? storeId,
            productId: item.productId,
            type: movementType,
            quantity: -qty,
            reason: `${actionLabel} commande #${orderId}`,
            orderId,
          });
        }
      }
    });
  }

  // Lightweight fetch of recent orders for duplicate detection during import.
  async getOrdersSince(storeId: number, since: Date): Promise<Order[]> {
    return await db.select().from(orders).where(
      and(eq(orders.storeId, storeId), gte(orders.createdAt, since)),
    );
  }

  /**
   * Dashboard-specific order lookup: push exact-match non-date filters to SQL
   * before hydration. Product/date filters stay in the route to preserve
   * unlinked-product matching and shipping-date cohort semantics.
   */
  async getStatsOrdersByStore(storeId: number, filters: {
    city?: string; agentId?: number; source?: string; shippingProvider?: string;
    utmSource?: string; utmCampaign?: string; magasinId?: number;
  }): Promise<OrderWithDetails[]> {
    const predicates = [eq(orders.storeId, storeId)];
    if (filters.city) predicates.push(eq(orders.customerCity, filters.city));
    if (filters.agentId !== undefined) predicates.push(eq(orders.assignedToId, filters.agentId));
    if (filters.source) predicates.push(eq(orders.source, filters.source));
    if (filters.shippingProvider) predicates.push(eq(orders.shippingProvider, filters.shippingProvider));
    if (filters.utmSource) predicates.push(eq(orders.utmSource, filters.utmSource));
    if (filters.utmCampaign) predicates.push(eq(orders.utmCampaign, filters.utmCampaign));
    if (filters.magasinId !== undefined) predicates.push(eq(orders.magasinId, filters.magasinId));
    const rows = await db.select().from(orders)
      .where(and(...predicates)).orderBy(desc(orders.createdAt));
    return this.hydrateOrders(rows);
  }

  async getOrdersByStore(storeId: number, status?: string, limit?: number, offset?: number): Promise<OrderWithDetails[]> {
    let query: any;
    if (status) {
      query = db.select().from(orders)
        .where(and(eq(orders.storeId, storeId), eq(orders.status, status)))
        .orderBy(desc(orders.createdAt));
    } else {
      query = db.select().from(orders)
        .where(eq(orders.storeId, storeId))
        .orderBy(desc(orders.createdAt));
    }
    // Pagination is opt-in: callers that need the full set (stats, exports,
    // profit engine) call without limit and are unaffected.
    if (typeof limit === "number") query = query.limit(limit);
    if (typeof offset === "number") query = query.offset(offset);

    const allOrders = await query;
    const hydrated = await this.hydrateOrders(allOrders);

    // Compute phone duplicate map from in-memory list (O(n), no extra query)
    const phoneMap = new Map<string, { count: number; dates: string[] }>();
    for (const o of allOrders) {
      if (!o.customerPhone) continue;
      if (!phoneMap.has(o.customerPhone)) phoneMap.set(o.customerPhone, { count: 0, dates: [] });
      const entry = phoneMap.get(o.customerPhone)!;
      entry.count++;
      if (o.createdAt) entry.dates.push(o.createdAt instanceof Date ? o.createdAt.toISOString() : String(o.createdAt));
    }
    for (const o of hydrated) {
      const info = phoneMap.get(o.customerPhone ?? "") ?? { count: 1, dates: [] };
      (o as any).duplicateCount = info.count;
      (o as any).duplicateOrderDates = info.dates;
    }
    return hydrated;
  }

  /**
   * Lightweight carrier polling source. Background jobs only need the order
   * row itself, never items/products/agents/magasin hydration or duplicate
   * metadata. Keeping cron traffic on this path prevents carrier sync from
   * competing with interactive users for DB/CPU.
   */
  async getCarrierOrdersForSync(storeId: number, provider: string): Promise<Order[]> {
    return db.select().from(orders)
      .where(and(
        eq(orders.storeId, storeId),
        // Legacy integrations have stored carrier labels with mixed case or
        // whitespace. A strict equality silently excluded those parcels from
        // polling forever (especially some older NearYa connections).
        provider.toLowerCase() === 'nearya'
          ? sql`LOWER(TRIM(COALESCE(${orders.shippingProvider}, ''))) = 'nearya'`
          : eq(orders.shippingProvider, provider),
        sql`${orders.trackNumber} IS NOT NULL`,
        sql`${orders.trackNumber} <> ''`,
        // Nearya may progress from REFUSÉ to preparation/ready/returned.
        // Keep polling refused and return parcels until the return is physically
        // confirmed; other carriers retain their existing terminal exclusions.
        provider.toLowerCase() === 'nearya'
          ? sql`${orders.returnConfirmedAt} IS NULL AND (
              LOWER(TRIM(COALESCE(${orders.status}, ''))) NOT IN ('retour recu', 'retour reçu')
              AND (
                LOWER(TRIM(COALESCE(${orders.status}, ''))) NOT IN ('delivered', 'livré', 'livrée', 'livré *', 'livrée *', 'livraison effectuée', 'remis au client', 'livré au client')
                OR COALESCE(${orders.updatedAt}, ${orders.createdAt}) >= NOW() - INTERVAL '45 days'
              )
            )`
          : sql`LOWER(COALESCE(${orders.status}, '')) NOT IN ('delivered', 'livré', 'livrée', 'refused', 'refusé', 'retour recu', 'retour reçu', 'returned', 'retourné', 'retournée')`
      ))
      .orderBy(desc(orders.createdAt));
  }

  /**
   * Nearya fee repair source. Unlike carrier polling, fee backfill MUST include
   * terminal orders (delivered/refused/returned) because those are precisely
   * the rows users need for monthly delivery-cost reporting.
   */
  async getNearyaOrdersMissingShippingCost(storeId: number): Promise<Order[]> {
    return db.select().from(orders)
      .where(and(
        eq(orders.storeId, storeId),
        sql`LOWER(TRIM(COALESCE(${orders.shippingProvider}, ''))) = 'nearya'`,
        sql`COALESCE(${orders.shippingCost}, 0) <= 0`
      ))
      .orderBy(desc(orders.createdAt));
  }

  async getOrdersByAgent(agentId: number): Promise<OrderWithDetails[]> {
    const allOrders = await db.select().from(orders)
      .where(eq(orders.assignedToId, agentId))
      .orderBy(desc(orders.createdAt));
    return this.hydrateOrders(allOrders);
  }

  async getOrdersByPhone(storeId: number, phone: string): Promise<OrderWithDetails[]> {
    // Normalize: strip leading zeros / country code variants so we match broadly
    const normalized = phone.replace(/^\+?212/, '0').replace(/^00212/, '0');
    const allOrders = await db.select().from(orders)
      .where(and(
        eq(orders.storeId, storeId),
        or(
          eq(orders.customerPhone, phone),
          eq(orders.customerPhone, normalized),
          like(orders.customerPhone, `%${normalized.slice(-9)}`),
        ),
      ))
      .orderBy(desc(orders.createdAt));
    return this.hydrateOrders(allOrders);
  }

  /**
   * Active orders for a phone in a store, most recent first.
   * Used by the carrier-webhook phone fallback to link a status update onto the
   * original order (e.g. a Shopify order that still carries the product name)
   * instead of auto-creating a product-less duplicate. Excludes finished orders
   * (delivered/refused/returned) so we only touch orders still in flight.
   */
  async getActiveOrdersByPhone(storeId: number, phone: string): Promise<Order[]> {
    const digits = phone.replace(/\D/g, "");
    if (!digits) return [];
    const local = digits.startsWith("212")
      ? `0${digits.slice(3)}`
      : (digits.startsWith("0") ? digits : `0${digits}`);
    const intl = digits.startsWith("212") ? digits : `212${local.slice(1)}`;
    const variants = Array.from(new Set([digits, phone, local, intl, `+${intl}`]));
    const rows = await db.select().from(orders)
      .where(and(
        eq(orders.storeId, storeId),
        or(
          inArray(orders.customerPhone, variants),
          like(orders.customerPhone, `%${local.slice(-9)}`),
        ),
      ))
      .orderBy(desc(orders.createdAt));
    // Exclude finished orders. Filter in JS (case-insensitive) so French status
    // variants stored by raw imports/webhooks (livré, livrée, retourné, …) are
    // all treated as finished, not just the canonical English values.
    const FINISHED_STATUSES = new Set([
      "delivered", "livré", "livre", "livrée", "livree",
      "refused", "refusé", "refuse",
      "retourné", "retourne", "returned",
      "retour recu", "retour reçu",
    ]);
    return rows.filter(r => !FINISHED_STATUSES.has((r.status || "").toLowerCase().trim()));
  }

  private async hydrateOrders(allOrders: Order[]): Promise<OrderWithDetails[]> {
    if (allOrders.length === 0) return [];

    const orderIds   = allOrders.map(o => o.id);
    const agentIds   = Array.from(new Set(allOrders.map(o => o.assignedToId).filter((id): id is number => id != null)));
    const magasinIds = Array.from(new Set(allOrders.map(o => (o as any).magasinId).filter((id): id is number => id != null)));

    // Collect storeIds for YouCan orders that have no magasinId — we'll
    // look up the integration's connectionName (= YouCan shop name) to
    // populate the "Boutique" column for those orders.
    const youcanStoreIds = Array.from(new Set(
      allOrders
        .filter(o => (o as any).source === 'youcan' && !(o as any).magasinId)
        .map(o => o.storeId)
        .filter((id): id is number => id != null)
    ));

    // ── batched queries ──────────────────────────────────────────────────
    const [allItems, allAgents, allMagasins, youcanIntegrations] = await Promise.all([
      db.select().from(orderItems).where(inArray(orderItems.orderId, orderIds)),
      agentIds.length > 0
        ? db.select().from(users).where(inArray(users.id, agentIds))
        : Promise.resolve([]),
      magasinIds.length > 0
        ? db.select({ id: stores.id, name: stores.name }).from(stores).where(inArray(stores.id, magasinIds))
        : Promise.resolve([]),
      youcanStoreIds.length > 0
        ? db.select({ storeId: storeIntegrations.storeId, name: storeIntegrations.connectionName })
            .from(storeIntegrations)
            .where(and(
              inArray(storeIntegrations.storeId, youcanStoreIds),
              eq(storeIntegrations.provider, 'youcan')
            ))
        : Promise.resolve([]),
    ]);

    // Fetch all products referenced by items in one query
    const productIds = Array.from(new Set(allItems.map(i => i.productId).filter((id): id is number => id != null)));
    const allProducts = productIds.length > 0
      ? await db.select().from(products).where(inArray(products.id, productIds))
      : [];

    // Build lookup maps
    const itemsByOrder  = new Map<number, typeof allItems>();
    for (const item of allItems) {
      if (!itemsByOrder.has(item.orderId)) itemsByOrder.set(item.orderId, []);
      itemsByOrder.get(item.orderId)!.push(item);
    }
    const agentById   = new Map(allAgents.map(a => [a.id, a]));
    const productById = new Map(allProducts.map(p => [p.id, p]));
    const magasinById = new Map(allMagasins.map(m => [m.id, m]));
    // Map storeId → YouCan shop name (for orders with source='youcan' and no magasinId)
    const youcanNameByStoreId = new Map(
      youcanIntegrations.map(i => [i.storeId, i.name])
    );

    // Assemble results
    return allOrders.map(order => {
      const orderItemsList = itemsByOrder.get(order.id) || [];
      const itemsWithProducts = orderItemsList.map(item => ({
        ...item,
        product: item.productId
          ? this.sanitizeOrderItemProduct(productById.get(item.productId), order.storeId)
          : undefined,
      }));
      const mid = (order as any).magasinId as number | null | undefined;
      const isYoucan = (order as any).source === 'youcan';
      return {
        ...order,
        agent:   order.assignedToId ? agentById.get(order.assignedToId) ?? null : null,
        magasin: (mid && magasinById.get(mid)) || null,
        items:   itemsWithProducts,
        // Include the YouCan shop name so the Boutique column can show it
        // for YouCan orders that have no magasinId association.
        youcanStoreName: (isYoucan && !mid)
          ? (youcanNameByStoreId.get(order.storeId!) ?? null)
          : null,
      } as OrderWithDetails;
    });
  }

  async getOrder(id: number): Promise<OrderWithDetails | undefined> {
    const [order] = await db.select().from(orders).where(eq(orders.id, id));
    if (!order) return undefined;
    
    const orderItemsList = await db.select().from(orderItems).where(eq(orderItems.orderId, order.id));
    const agent = order.assignedToId ? (await db.select().from(users).where(eq(users.id, order.assignedToId)))[0] : null;
    
    const itemsWithProducts = await Promise.all(orderItemsList.map(async (item) => {
      const [product] = await db.select().from(products).where(eq(products.id, item.productId));
      return { ...item, product: this.sanitizeOrderItemProduct(product, order.storeId) };
    }));
    
    return {
      ...order,
      agent,
      items: itemsWithProducts
    };
  }

  async getFilteredOrders(storeId: number, filters: {
    status?: string; agentId?: number; city?: string; source?: string;
    utmSource?: string; utmCampaign?: string; magasinId?: number;
    productId?: number;
    dateFrom?: string; dateTo?: string; dateType?: string; search?: string; page?: number; limit?: number;
  }, agentOnly?: number | number[], mediaBuyerOnly?: number): Promise<{ orders: OrderWithDetails[]; total: number }> {
    const conditions: any[] = [eq(orders.storeId, storeId)];

    if (agentOnly) {
      // A number is one agent; an array is a team lead's team. An empty array
      // is NOT "no filter" — it means a lead with nobody under them, so it must
      // still match nothing rather than fall through to the whole store.
      if (Array.isArray(agentOnly)) {
        conditions.push(agentOnly.length ? inArray(orders.assignedToId, agentOnly) : sql`false`);
      } else {
        conditions.push(eq(orders.assignedToId, agentOnly));
      }
    }

    // Media buyer scoping: show only orders attributed to this buyer (by ID or UTM pattern)
    if (mediaBuyerOnly) {
      const [buyer] = await db.select({ buyerCode: users.buyerCode }).from(users).where(eq(users.id, mediaBuyerOnly));
      const buyerCode = buyer?.buyerCode;
      conditions.push(
        buyerCode
          ? or(
              eq(orders.mediaBuyerId, mediaBuyerOnly),
              sql`${orders.utmSource} ILIKE ${buyerCode + '*%'}`,
              sql`upper(${orders.utmSource}) = upper(${buyerCode})`
            )
          : eq(orders.mediaBuyerId, mediaBuyerOnly)
      );
    }

    const carrierRefusal = sql`(
      translate(lower(trim(coalesce(${orders.status}, ''))), 'éèêë', 'eeee') NOT LIKE 'annule (%'
      AND translate(lower(trim(coalesce(${orders.status}, ''))), 'éèêë', 'eeee') <> 'annule par client'
      AND nullif(trim(${orders.trackNumber}), '') IS NOT NULL
      AND nullif(trim(coalesce(nullif(${orders.shippingProvider}, ''), ${orders.carrierName}, '')), '') IS NOT NULL
      AND (
        translate(lower(trim(coalesce(${orders.status}, ''))), 'éèêë', 'eeee') IN (${sql.join(CARRIER_REFUSAL_CODES.map(s=>sql`${s}`),sql`, `)})
        OR translate(lower(trim(split_part(coalesce(${orders.commentStatus}, ''), ' | ', 1))), 'éèêë', 'eeee') IN (${sql.join(CARRIER_REFUSAL_CODES.map(s=>sql`${s}`),sql`, `)})
      )
    )`;

    if (filters.status) {
      if (filters.status === 'annule_group') {
        conditions.push(sql`(LOWER(${orders.status}) LIKE 'annul%' OR LOWER(${orders.status}) = 'supprimé' OR ${orders.commentStatus} ILIKE '%supprim%') AND NOT ${carrierRefusal}`);
      } else if (filters.status === 'pas_reponse_group') {
        // Matches "Pas de réponse 1" through "Pas de réponse 4"
        // and any future numbered variants without code changes.
        conditions.push(sql`${orders.status} LIKE 'Pas de réponse%'`);
      } else if (filters.status === 'suivi_group') {
        conditions.push(sql`NOT ${carrierRefusal}`);
        // Primary: any order that has been shipped (has a tracking number) and isn't in a terminal state.
        // This catches orders whose carrier sent a custom status not in our internal status list.
        // Secondary fallback: explicit list that also covers Moroccan carrier in-transit statuses.
        // Supprimée orders are excluded from Suivi (they go to Annulés).
        conditions.push(
          or(
            and(
              sql`${orders.trackNumber} IS NOT NULL`,
              sql`${orders.trackNumber} != ''`,
              sql`LOWER(${orders.status}) NOT IN ('nouveau', 'confirme', 'confirme_reporte', 'delivered', 'livré', 'livrée', 'refused', 'refusé', 'supprimé', 'supprimée', 'retourné', 'retournée', 'returned', 'retour recu', 'en cours de retour')`,
              sql`LOWER(${orders.status}) NOT LIKE '%retour%'`,
              sql`LOWER(${orders.status}) NOT LIKE 'annul%'`,
              sql`(${orders.commentStatus} IS NULL OR ${orders.commentStatus} NOT ILIKE '%supprim%')`
            ),
            inArray(orders.status, [
              'in_progress', 'expédié', 'Attente De Ramassage',
              // Moroccan carrier in-transit statuses
              'En Voyage', 'À préparer', 'Ramassé', 'En transit', 'Reçu',
              'En cours de distribution', 'Programmé', 'En stock', 'Changer destinataire',
              // Postponed delivery
              'Reporté',
            ])
          )
        );
        // Also exclude deleted parcels caught via commentStatus on any status path
        conditions.push(sql`(${orders.commentStatus} IS NULL OR ${orders.commentStatus} NOT ILIKE '%supprim%')`);
      } else if (filters.status === 'retour_group') {
        // Catch both: (a) orders whose internal status contains "retour" (correct mapping),
        // and (b) legacy orders stored as "refused" whose commentStatus contains "retour"
        // (old webhook mapping bug where "retour" raw text → "refused" internal status).
        conditions.push(sql`(
          -- Same return truth used by Dashboard: a return-looking carrier/order
          -- status OR a returned stock-ledger movement. comment_status matters
          -- because some carriers (notably Nearya legacy rows) preserve the raw
          -- carrier return label there while status can still be "refused".
          LOWER(COALESCE(${orders.status}, '')) LIKE '%retour%'
          OR LOWER(COALESCE(${orders.status}, '')) = 'returned'
          OR LOWER(COALESCE(${orders.commentStatus}, '')) LIKE '%retour%'
          OR EXISTS (
            SELECT 1 FROM stock_movements sm
            WHERE sm.order_id = ${orders.id}
              AND sm.store_id = ${storeId}
              AND sm.type = 'returned'
          )
        )`);
      } else if (filters.status === 'retour_en_route') {
        // In-transit returns only: status contains "retour" but is NOT a terminal arrival
        // ("retourné", "retournée", "retour recu") AND not yet physically confirmed by user.
        conditions.push(sql`(
          ((LOWER(${orders.status}) LIKE '%retour%' OR LOWER(${orders.status}) = 'returned') AND LOWER(${orders.status}) NOT IN ('retourné', 'retournée', 'returned', 'retour recu'))
          OR (${orders.status} = 'refused' AND LOWER(COALESCE(${orders.commentStatus}, '')) LIKE '%retour%'
              AND LOWER(COALESCE(${orders.commentStatus}, '')) NOT IN ('retourné', 'retournée', 'retour recu'))
        )`);
        conditions.push(sql`${(orders as any).returnConfirmedAt} IS NULL`);
      } else if (filters.status === 'retour_recu') {
        // "Reçus" = physically confirmed by the user (scan/button), regardless of carrier status.
        conditions.push(sql`${(orders as any).returnConfirmedAt} IS NOT NULL`);
      } else if (filters.status === 'retour_non_confirme') {
        conditions.push(sql`(
          LOWER(${orders.status}) LIKE '%retour%'
          OR LOWER(${orders.status}) = 'returned'
          OR (${orders.status} = 'refused' AND LOWER(COALESCE(${orders.commentStatus}, '')) LIKE '%retour%')
          OR EXISTS (
            SELECT 1 FROM stock_movements sm
            WHERE sm.order_id = ${orders.id}
              AND sm.store_id = ${storeId}
              AND sm.type = 'returned'
          )
        )`);
        conditions.push(sql`${(orders as any).returnConfirmedAt} IS NULL`);
      } else if (filters.status === 'retour_confirme') {
        conditions.push(sql`(
          LOWER(${orders.status}) LIKE '%retour%'
          OR LOWER(${orders.status}) = 'returned'
          OR (${orders.status} = 'refused' AND LOWER(COALESCE(${orders.commentStatus}, '')) LIKE '%retour%')
          OR EXISTS (
            SELECT 1 FROM stock_movements sm
            WHERE sm.order_id = ${orders.id}
              AND sm.store_id = ${storeId}
              AND sm.type = 'returned'
          )
        )`);
        conditions.push(sql`${(orders as any).returnConfirmedAt} IS NOT NULL`);
      } else if (filters.status === 'delivered') {
        // Carrier raw delivered labels (including Nearya) belong in Livrées,
        // even though we preserve the exact carrier status text on the order.
        conditions.push(sql`LOWER(${orders.status}) IN ('delivered', 'livré', 'livrée', 'livré *', 'livrée *', 'livraison effectuée', 'remis au client', 'livré au client') AND NOT ${carrierRefusal}`);
      } else if (filters.status === 'refused') {
        // Expand the refused filter to include all carrier issue/refused statuses
        conditions.push(or(carrierRefusal, inArray(orders.status, [
          'refused',
          'Client intéressé', 'Remboursé', 'Adresse inconnue', 'Retour en route',
          'Incompatibilité avec les attentes', 'Article retourné', "Erreur d'expédition",
          'Pas de réponse + SMS', 'Boîte vocale', 'Pas réponse 1 (Suivi)',
          'Pas réponse 2 (Suivi)', 'Pas réponse 3 (Suivi)', 'Demande retour',
        ])));
      } else if (filters.status === 'retour ready') {
        // Carrier variants can differ in case and use spaces or underscores.
        conditions.push(sql`LOWER(REPLACE(TRIM(${orders.status}), '_', ' ')) IN ('retour ready', 'return ready', 'ready')`);
      } else if (filters.status === 'returned') {
        conditions.push(sql`LOWER(TRIM(${orders.status})) = 'returned'`);
      } else if (filters.status === 'mis en distribution') {
        conditions.push(sql`LOWER(TRIM(${orders.status})) = 'mis en distribution'`);
      } else if (filters.status === 'expédié') {
        conditions.push(sql`LOWER(TRIM(${orders.status})) IN ('expédié', 'expedie')`);
      } else if (filters.status === 'Reporté' || filters.status === 'Hors zone') {
        conditions.push(sql`LOWER(TRIM(${orders.status})) = ${filters.status.toLowerCase()}`);
      } else if (filters.status === 'in_progress') {
        conditions.push(eq(orders.status, 'in_progress'));
        conditions.push(sql`(${orders.commentStatus} IS NULL OR ${orders.commentStatus} NOT ILIKE '%supprim%')`);
      } else {
        conditions.push(eq(orders.status, filters.status));
      }
    }
    if (filters.agentId) {
      conditions.push(eq(orders.assignedToId, filters.agentId));
    }
    if (filters.city) {
      conditions.push(eq(orders.customerCity, filters.city));
    }
    if (filters.source) {
      conditions.push(eq(orders.source, filters.source));
    }
    if (filters.utmSource) {
      conditions.push(eq(orders.utmSource, filters.utmSource));
    }
    if (filters.utmCampaign) {
      conditions.push(eq(orders.utmCampaign, filters.utmCampaign));
    }
    if (filters.magasinId) {
      conditions.push(eq(orders.magasinId, filters.magasinId));
    }
    if (filters.productId) {
      conditions.push(
        sql`${orders.id} IN (
          SELECT DISTINCT ${orderItems.orderId}
          FROM ${orderItems}
          WHERE ${orderItems.productId} = ${filters.productId}
        )`
      );
    }
    if (filters.dateFrom || filters.dateTo) {
      const dateCol = filters.dateType === 'updatedAt'
        ? orders.updatedAt
        : filters.dateType === 'pickupDate'
          ? orders.pickupDate
          : orders.createdAt;
      if (filters.dateFrom) {
        conditions.push(gte(dateCol, new Date(filters.dateFrom + 'T00:00:00.000+01:00')));
      }
      if (filters.dateTo) {
        conditions.push(lte(dateCol, new Date(filters.dateTo + 'T23:59:59.999+01:00')));
      }
    }
    if (filters.search) {
      const raw = filters.search.trim();
      const term = `%${raw}%`;

      // Normalize phone: strip all non-digits, then match last 9 digits
      const digitsOnly = raw.replace(/\D/g, '');
      const phoneSuffix = digitsOnly.length >= 6 ? `%${digitsOnly.slice(-9)}` : null;

      const searchConditions: any[] = [
        ilike(orders.customerName, term),
        ilike(orders.orderNumber, term),
        ilike(orders.customerCity, term),
        ilike(orders.customerAddress, term),
        ilike(orders.trackNumber, term),
      ];

      // Phone: match by suffix of digits (handles +212, 06, 6 prefixes)
      if (phoneSuffix) {
        searchConditions.push(
          sql`regexp_replace(${orders.customerPhone}, '[^0-9]', '', 'g') LIKE ${phoneSuffix}`
        );
      } else {
        searchConditions.push(ilike(orders.customerPhone, term));
      }

      // Product name: subquery on order_items joined with products
      const matchingOrderIds = db
        .select({ orderId: orderItems.orderId })
        .from(orderItems)
        .innerJoin(products, eq(orderItems.productId, products.id))
        .where(ilike(products.name, term));

      searchConditions.push(sql`${orders.id} IN (${matchingOrderIds})`);

      conditions.push(or(...searchConditions));
    }

    const whereClause = and(...conditions);
    const page = filters.page || 1;
    const limit = filters.limit || 25;
    const offset = (page - 1) * limit;

    // Count and page lookup are independent. Run them concurrently so the
    // orders screen waits for the slower query once instead of serially.
    const queryStartedAt = Date.now();
    const [countRows, allOrders] = await Promise.all([
      db.select({ value: count() }).from(orders).where(whereClause),
      db.select().from(orders)
        .where(whereClause)
        .orderBy(desc(orders.createdAt))
        .limit(limit)
        .offset(offset),
    ]);
    const total = countRows[0]?.value ?? 0;

    const queryMs = Date.now() - queryStartedAt;
    // Hydration and duplicate metadata only read the database and are independent.
    // Run both concurrently to avoid adding their latencies on every orders page.
    // Enrich the original rows with duplicate metadata, then preserve those fields
    // when hydrateOrders spreads each order into its returned object.
    const enrichmentStartedAt = Date.now();
    const [hydrated] = await Promise.all([
      this.hydrateOrders(allOrders),
      this.injectDuplicateCountsFromDB(storeId, allOrders),
    ]);
    // hydrateOrders constructs its result after asynchronous queries; ensure the
    // duplicate metadata is present regardless of which operation finished first.
    for (let i = 0; i < hydrated.length; i++) {
      (hydrated[i] as any).duplicateCount = (allOrders[i] as any).duplicateCount;
      (hydrated[i] as any).duplicateOrderDates = (allOrders[i] as any).duplicateOrderDates;
    }
    const enrichmentMs = Date.now() - enrichmentStartedAt;
    if (queryMs + enrichmentMs >= 1500) {
      // No customer details or search terms in logs; only timings and page size.
      console.warn(`[ORDERS-PERF] store=${storeId} page=${page} rows=${allOrders.length} query=${queryMs}ms enrichment=${enrichmentMs}ms`);
    }
    return { orders: hydrated, total };
  }

  /** Inject store-wide duplicate counts + dates for a page of orders (one batch query) */
  private async injectDuplicateCountsFromDB(storeId: number, orderList: any[]): Promise<void> {
    if (!orderList.length) return;
    const phones = [...new Set(orderList.map((o: any) => o.customerPhone).filter(Boolean))] as string[];
    if (!phones.length) return;

    // Aggregate in PostgreSQL instead of fetching every historical duplicate
    // as an individual JS object. The result is one row per page phone and
    // preserves all dates in descending order for the duplicate details UI.
    const phoneGroups = await db
      .select({
        phone: orders.customerPhone,
        duplicateCount: sql<number>`count(*)::integer`,
        dates: sql<Date[]>`array_agg(${orders.createdAt} ORDER BY ${orders.createdAt} DESC) FILTER (WHERE ${orders.createdAt} IS NOT NULL)`,
      })
      .from(orders)
      .where(and(eq(orders.storeId, storeId), inArray(orders.customerPhone, phones)))
      .groupBy(orders.customerPhone);

    const map = new Map<string, { count: number; dates: string[] }>();
    for (const group of phoneGroups) {
      if (!group.phone) continue;
      map.set(group.phone, {
        count: Number(group.duplicateCount),
        dates: (group.dates ?? []).map(d => d instanceof Date ? d.toISOString() : String(d)),
      });
    }

    for (const o of orderList) {
      const info = map.get(o.customerPhone ?? "");
      o.duplicateCount = info?.count ?? 1;
      o.duplicateOrderDates = info?.dates ?? [];
    }
  }

  async bulkAssignOrders(orderIds: number[], agentId: number, storeId: number): Promise<number> {
    if (orderIds.length === 0) return 0;
    const result = await db.update(orders)
      .set({ assignedToId: agentId })
      .where(and(inArray(orders.id, orderIds), eq(orders.storeId, storeId)))
      .returning();
    return result.length;
  }

  async bulkShipOrders(orderIds: number[], storeId: number): Promise<Order[]> {
    if (orderIds.length === 0) return [];
    // ── Eligibility for shipping ─────────────────────────────────────────
    // Only orders with status='confirme' AND no existing track number are
    // eligible. Previously this also accepted 'expédié' and 'Attente De
    // Ramassage', which let already-shipped orders be re-sent to the
    // carrier API → duplicate tracking numbers in the carrier system.
    // The track_number guard is defense-in-depth: even if a 'confirme'
    // row was wrongly left after a prior dispatch, we won't reship it.
    const eligible = await db.select().from(orders)
      .where(and(
        inArray(orders.id, orderIds),
        eq(orders.storeId, storeId),
        inArray(orders.status, [
          'confirme', 'expédié', 'Attente De Ramassage',
          'En Voyage', 'À préparer', 'Ramassé', 'En transit', 'Reçu',
          'En cours de distribution', 'Programmé', 'En stock', 'Changer destinataire',
          'En cours de réception au network', 'Arrivé au hub', 'En cours de livraison',
          'Sorti pour livraison', 'Pris en charge', 'Collecté', 'Chargé',
          'Confirmé par livreur', 'Confirmé par livreur *',
        ]),
        sql`(${orders.trackNumber} IS NULL OR ${orders.trackNumber} = '')`,
      ));
    // Hydrate items so bulk-ship quantity sums items[].quantity correctly
    // (without this, order.items is undefined and qty falls back to rawQuantity=1).
    return this.hydrateOrders(eligible);
  }

  async getOrdersByIds(orderIds: number[], storeId: number): Promise<Order[]> {
    if (orderIds.length === 0) return [];
    return db.select().from(orders)
      .where(and(inArray(orders.id, orderIds), eq(orders.storeId, storeId)));
  }

  async deleteOrder(id: number, storeId: number, deletedBy: number): Promise<void> {
    const deleted = await this.bulkDeleteOrders([id], storeId, deletedBy);
    if (deleted === 0) throw new Error('Order not found or access denied');
  }

  async bulkDeleteOrders(ids: number[], storeId: number, deletedBy: number): Promise<number> {
    if (ids.length === 0) return 0;
    const uniqueIds = Array.from(new Set(ids.filter(Number.isInteger)));
    if (uniqueIds.length === 0) return 0;

    return await db.transaction(async (tx) => {
      // Serialize user-triggered deletion and restoration actions per store so
      // "latest batch" cannot race another delete/restore transaction.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(735791, ${storeId})`);

      // Lock parent orders before collecting the snapshot. PostgreSQL foreign
      // key checks take a KEY SHARE lock on the referenced order, which
      // conflicts with FOR UPDATE: new/relinked dependent rows therefore wait
      // until this deletion commits or roll back when the parent disappears.
      await tx.execute(sql`
        SELECT ${orders.id}
        FROM ${orders}
        WHERE ${orders.storeId} = ${storeId}
          AND ${inArray(orders.id, uniqueIds)}
        FOR UPDATE
      `);

      const owned = await tx.select().from(orders)
        .where(and(inArray(orders.id, uniqueIds), eq(orders.storeId, storeId)));
      const ownedIds = owned.map(order => order.id);
      if (ownedIds.length === 0) return 0;

      // Lock every existing dependent row before reading its snapshot. Together
      // with the parent lock above, this prevents concurrent edits, unlinks,
      // inserts or relinks from falling between snapshot and deletion.
      await tx.execute(sql`SELECT ${orderItems.id} FROM ${orderItems} WHERE ${inArray(orderItems.orderId, ownedIds)} FOR UPDATE`);
      await tx.execute(sql`SELECT ${orderFollowUpLogs.id} FROM ${orderFollowUpLogs} WHERE ${inArray(orderFollowUpLogs.orderId, ownedIds)} FOR UPDATE`);
      await tx.execute(sql`SELECT ${aiLogs.id} FROM ${aiLogs} WHERE ${inArray(aiLogs.orderId, ownedIds)} FOR UPDATE`);
      await tx.execute(sql`SELECT ${aiConversations.id} FROM ${aiConversations} WHERE ${inArray(aiConversations.orderId as any, ownedIds)} FOR UPDATE`);
      await tx.execute(sql`SELECT ${stockLogs.id} FROM ${stockLogs} WHERE ${inArray(stockLogs.orderId as any, ownedIds)} FOR UPDATE`);
      await tx.execute(sql`SELECT ${stockMovements.id} FROM ${stockMovements} WHERE ${inArray(stockMovements.orderId as any, ownedIds)} FOR UPDATE`);

      // Keep transaction queries sequential. node-postgres uses one checked-out
      // client per transaction and concurrent client.query calls are deprecated.
      const items = await tx.select().from(orderItems).where(inArray(orderItems.orderId, ownedIds));
      const followUpLogs = await tx.select().from(orderFollowUpLogs).where(inArray(orderFollowUpLogs.orderId, ownedIds));
      const archivedAiLogs = await tx.select().from(aiLogs).where(inArray(aiLogs.orderId, ownedIds));
      const conversationRows = await tx.select({
        id: aiConversations.id,
        orderId: aiConversations.orderId,
        storeId: aiConversations.storeId,
      })
        .from(aiConversations).where(inArray(aiConversations.orderId as any, ownedIds));
      const stockLogRows = await tx.select({
        id: stockLogs.id,
        orderId: stockLogs.orderId,
        storeId: stockLogs.storeId,
      })
        .from(stockLogs).where(inArray(stockLogs.orderId as any, ownedIds));
      const existingStockMovementRows = await tx.select({
        id: stockMovements.id,
        orderId: stockMovements.orderId,
        storeId: stockMovements.storeId,
      })
        .from(stockMovements).where(inArray(stockMovements.orderId as any, ownedIds));

      // The database cannot express cross-table tenant equality in a foreign
      // key. Fail closed before any mutation if legacy/corrupt data links one
      // store's order to another store's product or store-owned log.
      const itemProductIds = Array.from(new Set(
        items.flatMap(item => item.productId == null ? [] : [item.productId]),
      ));
      if (itemProductIds.length > 0) {
        const ownedProducts = await tx.select({ id: products.id }).from(products)
          .where(and(
            inArray(products.id, itemProductIds),
            eq(products.storeId, storeId),
          ));
        if (ownedProducts.length !== itemProductIds.length) {
          throw new Error("Une commande référence un produit d'un autre magasin; suppression annulée");
        }
      }
      if (archivedAiLogs.some(log => log.storeId !== storeId)) {
        throw new Error("Une commande référence un journal IA d'un autre magasin; suppression annulée");
      }
      if (conversationRows.some(row => row.storeId !== storeId)) {
        throw new Error("Une commande référence une conversation d'un autre magasin; suppression annulée");
      }
      if (stockLogRows.some(row => row.storeId !== storeId)) {
        throw new Error("Une commande référence un journal de stock d'un autre magasin; suppression annulée");
      }
      if (existingStockMovementRows.some(row => row.storeId !== storeId)) {
        throw new Error("Une commande référence un mouvement de stock d'un autre magasin; suppression annulée");
      }

      const deletionStockMovementIds: number[] = [];
      const confirmedIds = new Set(owned.filter(order => order.status === 'confirme').map(order => order.id));
      for (const item of items) {
        if (confirmedIds.has(item.orderId) && item.productId) {
          const updatedProducts = await tx.update(products)
            .set({ stock: sql`stock + ${item.quantity}` })
            .where(and(
              eq(products.id, item.productId),
              eq(products.storeId, storeId),
            ))
            .returning({ id: products.id });
          if (updatedProducts.length !== 1) {
            throw new Error("Produit lié introuvable dans ce magasin; suppression annulée");
          }
          const [movement] = await tx.insert(stockMovements).values({
            storeId,
            productId: item.productId,
            type: 'adjustment',
            quantity: item.quantity,
            orderId: item.orderId,
            userId: deletedBy,
            reason: `Stock restauré — commande #${item.orderId} (confirmée) supprimée`,
          }).returning({ id: stockMovements.id });
          deletionStockMovementIds.push(movement.id);
        }
      }

      const snapshot: OrderDeletionSnapshot = {
        version: 2,
        orders: owned,
        items,
        followUpLogs,
        aiLogs: archivedAiLogs,
        aiConversationLinks: conversationRows
          .filter((row): row is { id: number; orderId: number; storeId: number } => row.orderId != null)
          .map(({ id, orderId }) => ({ id, orderId })),
        stockLogLinks: stockLogRows
          .filter((row): row is { id: number; orderId: number; storeId: number } => row.orderId != null)
          .map(({ id, orderId }) => ({ id, orderId })),
        stockMovementLinks: existingStockMovementRows
          .filter((row): row is { id: number; orderId: number; storeId: number } => row.orderId != null)
          .map(({ id, orderId }) => ({ id, orderId })),
        deletionStockMovementIds,
      };

      await tx.insert(orderDeletionBatches).values({
        storeId,
        deletedBy,
        orderCount: ownedIds.length,
        snapshot,
      });

      await tx.delete(aiLogs).where(and(
        inArray(aiLogs.orderId, ownedIds),
        eq(aiLogs.storeId, storeId),
      ));
      await tx.update(aiConversations).set({ orderId: null }).where(and(
        inArray(aiConversations.orderId as any, ownedIds),
        eq(aiConversations.storeId, storeId),
      ));
      await tx.delete(orderFollowUpLogs).where(inArray(orderFollowUpLogs.orderId, ownedIds));
      await tx.update(stockLogs).set({ orderId: null } as any).where(and(
        inArray(stockLogs.orderId as any, ownedIds),
        eq(stockLogs.storeId, storeId),
      ));
      await tx.delete(orderItems).where(inArray(orderItems.orderId, ownedIds));
      const deleted = await tx.delete(orders)
        .where(and(inArray(orders.id, ownedIds), eq(orders.storeId, storeId)))
        .returning({ id: orders.id });

      if (deleted.length !== ownedIds.length) {
        throw new Error("La suppression n'a pas pu être archivée complètement");
      }
      return deleted.length;
    });
  }

  async getOrderDeletionHistory(storeId: number): Promise<any[]> {
    const batches = await db.select({
      id: orderDeletionBatches.id,
      deletedBy: orderDeletionBatches.deletedBy,
      deletedAt: orderDeletionBatches.deletedAt,
      orderCount: orderDeletionBatches.orderCount,
      snapshot: orderDeletionBatches.snapshot,
      restoredBy: orderDeletionBatches.restoredBy,
      restoredAt: orderDeletionBatches.restoredAt,
      deletedByName: users.username,
    })
      .from(orderDeletionBatches)
      .leftJoin(users, eq(orderDeletionBatches.deletedBy, users.id))
      .where(eq(orderDeletionBatches.storeId, storeId))
      .orderBy(desc(orderDeletionBatches.id))
      .limit(100);

    return batches.map((batch: any) => {
      const snapshot = batch.snapshot as OrderDeletionSnapshot;
      const archivedOrders = snapshot?.version === 2 && Array.isArray(snapshot.orders) ? snapshot.orders : [];
      return {
        id: batch.id,
        deletedBy: batch.deletedBy,
        deletedByName: batch.deletedByName || "Utilisateur supprimé",
        deletedAt: batch.deletedAt,
        orderCount: batch.orderCount,
        restoredBy: batch.restoredBy,
        restoredAt: batch.restoredAt,
        canRestore: !batch.restoredAt,
        orders: archivedOrders.map((order: any) => ({
          id: order.id,
          orderNumber: order.orderNumber,
          customerName: order.customerName,
          customerPhone: order.customerPhone,
          city: order.city,
          status: order.status,
          totalPrice: order.totalPrice,
          createdAt: order.createdAt,
        })),
      };
    });
  }

  async getLatestOrderDeletion(storeId: number): Promise<OrderDeletionUndoState> {
    const [batch] = await db.select().from(orderDeletionBatches)
      .where(eq(orderDeletionBatches.storeId, storeId))
      .orderBy(desc(orderDeletionBatches.id))
      .limit(1);
    if (!batch || batch.restoredAt) return { available: false };

    const snapshot = batch.snapshot as OrderDeletionSnapshot;
    if (snapshot.version !== 2 || !Array.isArray(snapshot.orders)) {
      return { available: false };
    }
    return {
      available: true,
      batchId: batch.id,
      orderCount: batch.orderCount,
      deletedAt: batch.deletedAt,
      orderNumbers: snapshot.orders.slice(0, 5).map(order => order.orderNumber),
    };
  }

  async restoreLatestOrderDeletion(storeId: number, restoredBy: number, expectedBatchId: number): Promise<{ restored: number; orderIds: number[] }> {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(735791, ${storeId})`);

      const [latest] = await tx.select().from(orderDeletionBatches)
        .where(eq(orderDeletionBatches.storeId, storeId))
        .orderBy(desc(orderDeletionBatches.id))
        .limit(1);
      if (!latest || latest.restoredAt) throw new Error("Rien à restaurer");
      if (latest.id !== expectedBatchId) {
        throw new Error("Une suppression plus récente existe; actualisez la page et confirmez à nouveau");
      }

      // Claim the batch atomically. Concurrent retries block on this row and
      // then return no row once the first transaction commits.
      const [claimed] = await tx.update(orderDeletionBatches)
        .set({ restoredAt: new Date(), restoredBy })
        .where(and(eq(orderDeletionBatches.id, latest.id), isNull(orderDeletionBatches.restoredAt)))
        .returning({ id: orderDeletionBatches.id });
      if (!claimed) throw new Error("Rien à restaurer");

      const snapshot = latest.snapshot as OrderDeletionSnapshot;
      if (snapshot.version !== 2 || snapshot.orders.length === 0) {
        throw new Error("Archive de suppression invalide");
      }

      const orderIds = snapshot.orders.map(order => order.id);
      const existing = await tx.select({ id: orders.id }).from(orders).where(inArray(orders.id, orderIds));
      if (existing.length > 0) {
        throw new Error("Certaines commandes existent déjà; restauration annulée");
      }

      if (snapshot.aiConversationLinks.length > 0) {
        const expectedIds = snapshot.aiConversationLinks.map(link => link.id);
        const currentLinks = await tx.select({ id: aiConversations.id, orderId: aiConversations.orderId })
          .from(aiConversations)
          .where(and(
            inArray(aiConversations.id, expectedIds),
            eq(aiConversations.storeId, storeId),
          ));
        if (currentLinks.length !== expectedIds.length || currentLinks.some(link => link.orderId !== null)) {
          throw new Error("Des conversations liées ont changé depuis la suppression; restauration annulée");
        }
      }
      if (snapshot.stockLogLinks.length > 0) {
        const expectedIds = snapshot.stockLogLinks.map(link => link.id);
        const currentLinks = await tx.select({ id: stockLogs.id, orderId: stockLogs.orderId })
          .from(stockLogs)
          .where(and(
            inArray(stockLogs.id, expectedIds),
            eq(stockLogs.storeId, storeId),
          ));
        if (currentLinks.length !== expectedIds.length || currentLinks.some(link => link.orderId !== null)) {
          throw new Error("Des journaux de stock liés ont changé depuis la suppression; restauration annulée");
        }
      }
      if (snapshot.stockMovementLinks.length > 0) {
        const expectedIds = snapshot.stockMovementLinks.map(link => link.id);
        const currentLinks = await tx.select({ id: stockMovements.id, orderId: stockMovements.orderId })
          .from(stockMovements)
          .where(and(
            inArray(stockMovements.id, expectedIds),
            eq(stockMovements.storeId, storeId),
          ));
        if (currentLinks.length !== expectedIds.length || currentLinks.some(link => link.orderId !== null)) {
          throw new Error("Des mouvements de stock liés ont changé depuis la suppression; restauration annulée");
        }
      }
      if (snapshot.deletionStockMovementIds.length > 0) {
        const currentMovements = await tx.select({ id: stockMovements.id }).from(stockMovements)
          .where(and(
            inArray(stockMovements.id, snapshot.deletionStockMovementIds),
            eq(stockMovements.storeId, storeId),
          ));
        if (currentMovements.length !== snapshot.deletionStockMovementIds.length) {
          throw new Error("Les ajustements de stock ont changé depuis la suppression; restauration annulée");
        }
      }

      const asDate = (value: unknown): Date | null =>
        value == null ? null : value instanceof Date ? value : new Date(String(value));
      const restoredOrders = snapshot.orders.map(order => ({
        ...order,
        returnConfirmedAt: asDate(order.returnConfirmedAt),
        createdAt: asDate(order.createdAt),
        updatedAt: asDate(order.updatedAt),
        lastActionAt: asDate(order.lastActionAt),
        pickupDate: asDate(order.pickupDate),
      }));
      await tx.insert(orders).values(restoredOrders as any);

      if (snapshot.items.length > 0) {
        await tx.insert(orderItems).values(snapshot.items as any);
      }
      if (snapshot.followUpLogs.length > 0) {
        await tx.insert(orderFollowUpLogs).values(snapshot.followUpLogs.map(log => ({
          ...log,
          createdAt: asDate(log.createdAt),
        })) as any);
      }
      if (snapshot.aiLogs.length > 0) {
        await tx.insert(aiLogs).values(snapshot.aiLogs.map(log => ({
          ...log,
          createdAt: asDate(log.createdAt),
        })) as any);
      }

      for (const link of snapshot.aiConversationLinks) {
        const updated = await tx.update(aiConversations)
          .set({ orderId: link.orderId })
          .where(and(
            eq(aiConversations.id, link.id),
            eq(aiConversations.storeId, storeId),
            isNull(aiConversations.orderId),
          ))
          .returning({ id: aiConversations.id });
        if (updated.length !== 1) {
          throw new Error("Une conversation liée a changé depuis la suppression; restauration annulée");
        }
      }
      for (const link of snapshot.stockLogLinks) {
        const updated = await tx.update(stockLogs)
          .set({ orderId: link.orderId } as any)
          .where(and(
            eq(stockLogs.id, link.id),
            eq(stockLogs.storeId, storeId),
            isNull(stockLogs.orderId),
          ))
          .returning({ id: stockLogs.id });
        if (updated.length !== 1) {
          throw new Error("Un journal de stock lié a changé depuis la suppression; restauration annulée");
        }
      }
      for (const link of snapshot.stockMovementLinks) {
        const updated = await tx.update(stockMovements)
          .set({ orderId: link.orderId })
          .where(and(
            eq(stockMovements.id, link.id),
            eq(stockMovements.storeId, storeId),
            isNull(stockMovements.orderId),
          ))
          .returning({ id: stockMovements.id });
        if (updated.length !== 1) {
          throw new Error("Un mouvement de stock lié a changé depuis la suppression; restauration annulée");
        }
      }

      const confirmedIds = new Set(snapshot.orders.filter(order => order.status === 'confirme').map(order => order.id));
      for (const item of snapshot.items) {
        if (confirmedIds.has(item.orderId) && item.productId) {
          const updated = await tx.update(products)
            .set({ stock: sql`stock - ${item.quantity}` })
            .where(and(
              eq(products.id, item.productId),
              eq(products.storeId, storeId),
            ))
            .returning({ id: products.id });
          if (updated.length === 0) {
            throw new Error(`Produit ${item.productId} introuvable; restauration annulée`);
          }
        }
      }
      if (snapshot.deletionStockMovementIds.length > 0) {
        await tx.delete(stockMovements).where(and(
          inArray(stockMovements.id, snapshot.deletionStockMovementIds),
          eq(stockMovements.storeId, storeId),
        ));
      }

      return { restored: orderIds.length, orderIds };
    });
  }

  async createOrder(order: InsertOrder, items: InsertOrderItem[]): Promise<Order> {
    console.log(`[Storage.createOrder] storeId=${order.storeId} orderNumber="${(order as any).orderNumber}" orderItems.length=${items.length}`);
    if (items.length > 0) {
      console.log(`[Storage.createOrder] FIRST ITEM:`, JSON.stringify(items[0]));
    }

    // Single point of city recovery, so every intake path benefits: Shopify,
    // WooCommerce, Sheets, the LP builder, bulk import and manual entry.
    // Some checkouts collect one free-text address and no city field, leaving
    // the Ville column empty and the order unshippable. Only ever fills a
    // blank — an existing city is never overwritten.
    if (!((order as any).customerCity || '').trim() && (order as any).customerAddress && order.storeId) {
      try {
        const guessed = await this.guessCityFromAddress(order.storeId, (order as any).customerAddress);
        if (guessed) {
          (order as any).customerCity = guessed;
          console.log(`[Storage.createOrder] city recovered from address: "${guessed}"`);
        } else {
          console.warn(`[Storage.createOrder] no city on order "${(order as any).orderNumber}" and none recognised in the address — Ville will be empty.`);
        }
      } catch (e: any) {
        console.warn(`[Storage.createOrder] city recovery failed: ${e?.message}`);
      }
    }

    const resolvedItems = order.storeId ? await resolveStockSkuItems(db, order.storeId, items) : items;
    const [newOrder] = await db.insert(orders).values(order).returning();
    
    if (items.length > 0) {
      const itemsToInsert = resolvedItems.map(item => ({ ...item, orderId: newOrder.id }));
      console.log(`[Storage.createOrder] Inserting ${itemsToInsert.length} order_item(s):`, JSON.stringify(itemsToInsert));
      for (const item of itemsToInsert) {
        await db.insert(orderItems).values(item);
      }
      console.log(`[Storage.createOrder] order_items inserted ✅`);
    }
    
    return newOrder;
  }

  // Return statuses that restore stock when transitioning FROM delivered
  private readonly RETURN_STATUSES = new Set(['retourné', 'refused', 'Annulé (fake)', 'Annulé par client', 'Annulé (faux numéro)', 'Annulé (double)', 'Annulé']);

  // ── Stock-commitment statuses ──
  // Confirme + Confirmé Reporté both reserve inventory: confirme_reporte
  // is a future-dated confirmation, so we deduct stock on first transition
  // INTO either status. The cron-driven promotion confirme_reporte → confirme
  // is therefore a no-op for stock (stock was already deducted earlier).
  private readonly CONFIRMED_FOR_STOCK = new Set(['confirme', 'confirme_reporte']);

  async updateOrderStatus(id: number, status: string, actorId?: number | null): Promise<Order | undefined> {
    return await db.transaction(async (tx) => {
      const [currentOrder] = await tx.select().from(orders).where(eq(orders.id, id));
      if (!currentOrder) return undefined;

      // A dispatched Sendit parcel must retain its carrier lifecycle and code.
      // Guard every caller before clearing comments, carrier fields or stock.
      assertSenditShipmentTransition(currentOrder, status);

      const prevStatus = currentOrder.status;

      // Stamp last_action_at / last_action_by ONLY when a human acted (actorId
      // is provided by the route handler). System-driven calls (webhooks,
      // sync jobs, auto-confirmation) omit actorId and don't bump the stamp.
      const setPayload: Record<string, any> = { status, updatedAt: new Date() };
      if (actorId != null) {
        setPayload.lastActionAt = new Date();
        setPayload.lastActionBy = actorId;
      }
      // When manually resetting to 'confirme', clear the carrier commentStatus
      // so the order no longer shows a stale carrier badge (e.g. "En cours de réception")
      if (status === 'confirme' && actorId != null) {
        setPayload.commentStatus = null;
      }

      // ── Carrier fields cleanup on status reversal ──────────────────────────
      // When a previously-shipped order is moved BACK to 'confirme' or 'nouveau',
      // clear all carrier-side fields so the order can be re-shipped cleanly.
      // Without this, bulk-ship's "trackNumber IS NULL" guard skips the order
      // because the old tracking number is still there.
      const wasShipped = ['expédié', 'Attente De Ramassage', 'in_progress', 'delivered', 'refused', 'retourné']
        .includes(prevStatus ?? '');
      const isReverting = (status === 'confirme' || status === 'nouveau') && wasShipped;
      if (isReverting) {
        setPayload.trackNumber      = null;
        setPayload.labelUrl         = null;
        setPayload.shippingProvider = null;
        setPayload.carrierId        = null;
        setPayload.carrierName      = null;
        setPayload.driverName       = null;
        setPayload.driverPhone      = null;
        setPayload.shippingCost     = 0;
        console.log(
          `[STATUS-REVERT] Order #${id}: ${prevStatus} → ${status} — cleared carrier fields ` +
          `(trackNumber, labelUrl, provider, carrier, driver, cost)`
        );
      }

      // Any transition AWAY from confirme_reporte (including the cron's
      // confirme_reporte → confirme promotion) clears the schedule so we
      // don't promote the same order twice.
      if (prevStatus === 'confirme_reporte' && status !== 'confirme_reporte') {
        setPayload.scheduledFor = null;
      }

      // ── Auto-populate pickupDate on ship transition ────────────────────
      // Whenever a status update moves an order into a "shipped" status,
      // stamp pickupDate = now() UNLESS one is already set. COALESCE keeps
      // this update-only-if-null so a later status change never overwrites
      // the original ship timestamp.
      if (SHIPPED_STATUS_SET.has(status)) {
        setPayload.pickupDate = sql`COALESCE(${orders.pickupDate}, ${new Date()})`;
      }

      const [updated] = await tx.update(orders)
        .set(setPayload)
        .where(eq(orders.id, id))
        .returning();

      // Central lifecycle audit: every status transition passes through this
      // method (human actions, carrier webhooks and background sync jobs).
      // Keeping it here makes the Historique complete going forward.
      if (prevStatus !== status) {
        let actorName: string | null = null;
        if (actorId != null) {
          const [actor] = await tx.select({ username: users.username }).from(users).where(eq(users.id, actorId));
          actorName = actor?.username ?? null;
        }
        await tx.insert(orderFollowUpLogs).values({
          orderId: id,
          agentId: actorId ?? null,
          agentName: actorName ?? (actorId != null ? "Utilisateur" : "Système / Transporteur"),
          note: `Statut: "${prevStatus || "—"}" → "${status}"`,
        });
      }

      const items = await linkStockSkuItems(tx, id, currentOrder.storeId!,
        await tx.select().from(orderItems).where(eq(orderItems.orderId, id)));

      // Store propriétaire de chaque produit — les mouvements de stock doivent
      // être attribués au store qui possède le produit (≠ store de la commande
      // pour les produits marketplace TajerDrop).
      const itemProductIds = items.map(i => i.productId).filter((x): x is number => x != null);
      const ownerRows = itemProductIds.length
        ? await tx.select({ id: products.id, storeId: products.storeId }).from(products).where(inArray(products.id, itemProductIds))
        : [];
      const productOwnerStore = new Map(ownerRows.map(r => [r.id, r.storeId]));
      const stockStoreFor = (productId: number | null) =>
        (productId != null ? productOwnerStore.get(productId) : undefined) ?? currentOrder.storeId!;

      // One order can have only one physical outbound movement. Status changes
      // after that movement are tracked on the order itself, not as another
      // negative ledger row.
      let hasOutboundMovement = Boolean((await tx.select({ id: stockMovements.id })
        .from(stockMovements)
        .where(and(
          eq(stockMovements.orderId, id),
          inArray(stockMovements.type, ['shipped', 'delivered']),
        ))
        .limit(1))[0]);

      // Resolve the exact inventory target for an order item.
      // SKU is authoritative when supplied by Shopify / YouCan / WooCommerce:
      // variant SKU -> that variant only; parent SKU -> parent only.
      // If an imported SKU is present but unknown, fail safe and do NOT touch
      // another product/variant's stock.
      const applyOutbound = async (item: any, movementType: 'shipped' | 'delivered', reason: string) => {
        if (!item.productId) return;
        const qty = Math.max(1, Number(item.quantity) || 1);
        const sku = String(item.sku || '').trim();
        const variants = await tx.select().from(productVariants).where(eq(productVariants.productId, item.productId));
        const variantBySku = sku ? variants.find(v => String(v.sku || '').trim() === sku) : undefined;
        const [parent] = await tx.select().from(products).where(eq(products.id, item.productId));
        if (!parent) return;

        if (variantBySku) {
          await tx.update(productVariants)
            .set({ stock: sql`GREATEST(0, ${productVariants.stock} - ${qty})` })
            .where(eq(productVariants.id, variantBySku.id));
          await tx.insert(stockLogs).values({
            storeId: stockStoreFor(item.productId), productId: item.productId, orderId: id,
            changeAmount: -qty, reason: `${reason} — variant ${variantBySku.name} [SKU: ${sku}]`,
          });
          await tx.insert(stockMovements).values({
            storeId: stockStoreFor(item.productId), productId: item.productId, variantId: variantBySku.id,
            type: movementType, quantity: -qty, orderId: id, userId: actorId ?? null,
            reason: `${reason} — variant ${variantBySku.name} [SKU: ${sku}]`,
          });
          return;
        }

        const parentSku = String(parent.sku || '').trim();
        if (sku && parentSku !== sku) {
          console.warn(`[STOCK-SKU-SAFE] Order #${id}: SKU "${sku}" not found for product #${item.productId}; stock unchanged`);
          return;
        }

        // No SKU means legacy/manual imports keep their existing parent-product
        // behaviour. A matching parent SKU is also safe to deduct here.
        await tx.update(products)
          .set({ stock: sql`GREATEST(0, ${products.stock} - ${qty})` })
          .where(eq(products.id, item.productId));
        await tx.insert(stockLogs).values({
          storeId: stockStoreFor(item.productId), productId: item.productId, orderId: id,
          changeAmount: -qty, reason: sku ? `${reason} [SKU: ${sku}]` : reason,
        });
        await tx.insert(stockMovements).values({
          storeId: stockStoreFor(item.productId), productId: item.productId,
          type: movementType, quantity: -qty, orderId: id, userId: actorId ?? null,
          reason: sku ? `${reason} [SKU: ${sku}]` : reason,
        });
      };

      // ── RULE 0.5: First-time shipped transition → one physical departure ──
      const isFirstShippedTransition = SHIPPED_STATUS_SET.has(status) &&
        status !== 'delivered' &&
        !SHIPPED_STATUS_SET.has(prevStatus ?? '');
      if (isFirstShippedTransition && !hasOutboundMovement) {
        for (const item of items) await applyOutbound(item, 'shipped', `Commande #${id} expédiée`);
        hasOutboundMovement = Boolean((await tx.select({ id: stockMovements.id })
          .from(stockMovements)
          .where(and(eq(stockMovements.orderId, id), inArray(stockMovements.type, ['shipped', 'delivered'])))
          .limit(1))[0]);
      }

      // ── RULE 1: First-time delivery ────────────────────────────────────
      if (status === 'delivered' && prevStatus !== 'delivered' && !hasOutboundMovement) {
        for (const item of items) await applyOutbound(item, 'delivered', `Commande #${id} livrée`);
        hasOutboundMovement = Boolean((await tx.select({ id: stockMovements.id })
          .from(stockMovements)
          .where(and(eq(stockMovements.orderId, id), inArray(stockMovements.type, ['shipped', 'delivered'])))
          .limit(1))[0]);
      }

      // ── RULE 2a: Retour → restauration AUTOMATIQUE (par défaut) ──────────
      // Auto-restore fires on isReturnStatus(status) — any status containing
      // "retour" (Retour Recu, retourné, En Cours De Retour, etc.) — NOT on
      // 'refused'/'Annulé' alone anymore. A refused/cancelled order doesn't
      // guarantee the package has physically started its way back to the
      // warehouse; a "retour" status is the carrier/workflow's actual signal
      // that it has. Gated by the store's returnStockPolicy: stores that want
      // stricter certainty (a physical scan) set 'manual_confirmation_only'
      // and this block is a no-op — RULE 2b / confirmReturnReceipt() below
      // is the only path that restores stock for them.
      const [existingReturnMovement] = await tx.select({ id: stockMovements.id })
        .from(stockMovements)
        .where(and(
          eq(stockMovements.orderId, id),
          eq(stockMovements.type, 'returned'),
        ))
        .limit(1);
      if (
        hasOutboundMovement &&
        !existingReturnMovement &&
        prevStatus !== status &&
        isReturnStatus(status)
      ) {
        const [storeRow] = await tx.select({ returnStockPolicy: stores.returnStockPolicy })
          .from(stores).where(eq(stores.id, currentOrder.storeId!));
        const policy = storeRow?.returnStockPolicy || 'auto_on_retour_status';
        if (policy !== 'manual_confirmation_only') {
          for (const item of items) {
            if (!item.productId) continue;
            const qty = Number(item.quantity);
            await tx.update(products)
              .set({ stock: sql`${products.stock} + ${qty}` })
              .where(eq(products.id, item.productId));
            await tx.insert(stockLogs).values({
              storeId: stockStoreFor(item.productId), productId: item.productId, orderId: id,
              changeAmount: qty,
              reason: `Retour commande #${id} → ${status}`,
            });
            await tx.insert(stockMovements).values({
              storeId: stockStoreFor(item.productId), productId: item.productId, type: 'returned', quantity: qty,
              orderId: id, userId: actorId ?? null,
              reason: `Retour commande #${id} → ${status}`,
            });
          }
        }
      }
      // ── RULE 2b: Retour en mode "confirmation manuelle" ────────────────────
      // Pas de restauration automatique quand returnStockPolicy vaut
      // 'manual_confirmation_only' (voir ci-dessus). Attend confirmReturnReceipt()
      // (scan douchette ou caméra). Rien à faire volontairement ici.

      return updated;
    });
  }

  async getStockLogs(storeId: number, productId?: number): Promise<StockLog[]> {
    const conds: any[] = [eq(stockLogs.storeId, storeId)];
    if (productId) conds.push(eq(stockLogs.productId, productId));
    return await db.select().from(stockLogs).where(and(...conds)).orderBy(desc(stockLogs.createdAt));
  }

  async getStockMovementsWithProducts(storeId: number, productId?: number): Promise<any[]> {
    const conds: any[] = [eq(stockMovements.storeId, storeId)];
    if (productId) conds.push(eq(stockMovements.productId, productId));
    const query = db
      .select({
        id:          stockMovements.id,
        storeId:     stockMovements.storeId,
        productId:   stockMovements.productId,
        variantId:   stockMovements.variantId,
        type:        stockMovements.type,
        quantity:    stockMovements.quantity,
        reason:      stockMovements.reason,
        orderId:     stockMovements.orderId,
      userId:      stockMovements.userId,
        createdAt:   stockMovements.createdAt,
        productName: products.name,
        productSku:  products.sku,
      performedByName: users.username,
      performedByEmail: users.email,
      })
      .from(stockMovements)
      .leftJoin(products, eq(stockMovements.productId, products.id))
    .leftJoin(users, eq(stockMovements.userId, users.id))
      .where(and(...conds))
      .orderBy(desc(stockMovements.createdAt));

    // The product History drawer derives lifetime totals from this response.
    // Its selected-product query must therefore include the complete ledger,
    // not the generic 500-row list cap used by the global history screen.
    return productId ? await query : await query.limit(500);
  }

  async assignOrder(id: number, agentId: number | null): Promise<Order | undefined> {
    const [updated] = await db.update(orders)
      .set({ assignedToId: agentId })
      .where(eq(orders.id, id))
      .returning();
    return updated;
  }

  async confirmReturnReceipt(storeId: number, orderId: number, actorId: number | null): Promise<{ success: boolean; message: string; order?: any }> {
    return await db.transaction(async (tx) => {
      const [order] = await tx.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.storeId, storeId)));
      if (!order) return { success: false, message: "Commande introuvable" };
      // Accept both new mapping (status contains "retour") and legacy mapping
      // (status = "refused" but commentStatus contains "retour" — old webhook bug).
      if (!isReturnStatus(order.status) && !isReturnStatus((order as any).commentStatus)) {
        return { success: false, message: `Cette commande n'est pas en statut retour (statut actuel: ${order.status})` };
      }
      if ((order as any).returnConfirmedAt) {
        return { success: false, message: `Retour déjà confirmé le ${new Date((order as any).returnConfirmedAt).toLocaleString('fr-FR')}` };
      }

      const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
      for (const item of items) {
        if (!item.productId) continue;
        const qty = Number(item.quantity);
        await tx.update(products)
          .set({ stock: sql`${products.stock} + ${qty}` })
          .where(eq(products.id, item.productId));
        await tx.insert(stockLogs).values({
          storeId,
          productId: item.productId,
          orderId,
          changeAmount: qty,
          reason: `Retour confirmé physiquement — commande #${orderId}`,
        });
        await tx.insert(stockMovements).values({
          storeId,
          productId: item.productId,
          type: 'returned',
          quantity: qty,
          orderId,
          userId: actorId,
          reason: `Retour confirmé physiquement (scan/tracking) — commande #${orderId}`,
        });
      }

      const [updated] = await tx.update(orders)
        .set({ returnConfirmedAt: new Date(), returnConfirmedBy: actorId } as any)
        .where(eq(orders.id, orderId))
        .returning();

      return { success: true, message: "Retour confirmé, stock mis à jour", order: updated };
    });
  }

  async getAdSpend(storeId: number, date?: string): Promise<AdSpendEntry[]> {
    if (date) {
      return await db.select().from(adSpendTracking)
        .where(and(eq(adSpendTracking.storeId, storeId), eq(adSpendTracking.date, date)));
    }
    return await db.select().from(adSpendTracking)
      .where(eq(adSpendTracking.storeId, storeId))
      .orderBy(desc(adSpendTracking.date));
  }

  async upsertAdSpend(entry: InsertAdSpend): Promise<AdSpendEntry> {
    const existing = await db.select().from(adSpendTracking)
      .where(and(
        eq(adSpendTracking.storeId, entry.storeId),
        eq(adSpendTracking.date, entry.date),
        entry.productId ? eq(adSpendTracking.productId, entry.productId) : sql`${adSpendTracking.productId} IS NULL`
      ));

    if (existing.length > 0) {
      const [updated] = await db.update(adSpendTracking)
        .set({ amount: entry.amount })
        .where(eq(adSpendTracking.id, existing[0].id))
        .returning();
      return updated;
    }

    const [created] = await db.insert(adSpendTracking).values(entry).returning();
    return created;
  }

  // ── Carrier Accounts (multi-account) ─────────────────────────────

  async getCarrierAccounts(storeId: number, carrierName?: string): Promise<CarrierAccount[]> {
    if (carrierName) {
      return db.select().from(carrierAccounts)
        .where(and(eq(carrierAccounts.storeId, storeId), eq(carrierAccounts.carrierName, carrierName)))
        .orderBy(desc(carrierAccounts.isDefault), desc(carrierAccounts.createdAt));
    }
    return db.select().from(carrierAccounts)
      .where(eq(carrierAccounts.storeId, storeId))
      .orderBy(desc(carrierAccounts.isDefault), desc(carrierAccounts.createdAt));
  }

  async getCarrierAccount(id: number): Promise<CarrierAccount | undefined> {
    const [acct] = await db.select().from(carrierAccounts).where(eq(carrierAccounts.id, id));
    return acct;
  }

  async createCarrierAccount(data: InsertCarrierAccount): Promise<CarrierAccount> {
    // If new account is marked as default, unset any existing default for same carrier
    if (data.isDefault === 1) {
      await db.update(carrierAccounts)
        .set({ isDefault: 0 })
        .where(and(
          eq(carrierAccounts.storeId, data.storeId),
          eq(carrierAccounts.carrierName, data.carrierName),
        ));
    }
    console.log(`[SHIPPING]: Attempting to save to carrier_accounts — store: ${data.storeId}, carrier: ${data.carrierName}, connection: "${data.connectionName}", apiKey length: ${data.apiKey?.length ?? 0}`);
    const [created] = await db.insert(carrierAccounts).values(data).returning();
    console.log(`[SHIPPING]: carrier_accounts INSERT success — new id: ${created.id}`);
    return created;
  }

  async updateCarrierAccount(id: number, data: Partial<InsertCarrierAccount>): Promise<CarrierAccount | undefined> {
    // If setting as default, clear others first
    if (data.isDefault === 1) {
      const acct = await this.getCarrierAccount(id);
      if (acct) {
        await db.update(carrierAccounts)
          .set({ isDefault: 0 })
          .where(and(
            eq(carrierAccounts.storeId, acct.storeId),
            eq(carrierAccounts.carrierName, acct.carrierName),
          ));
      }
    }
    const [updated] = await db.update(carrierAccounts)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(carrierAccounts.id, id))
      .returning();
    return updated;
  }

  async deleteCarrierAccount(id: number): Promise<void> {
    await db.delete(carrierAccounts).where(eq(carrierAccounts.id, id));
  }

  // ── Carrier city cache ───────────────────────────────────────────────────

  async getCarrierCities(storeId: number, carrierName: string): Promise<string[]> {
    const rows = await db.select().from(carrierCities)
      .where(and(eq(carrierCities.storeId, storeId), eq(carrierCities.carrierName, carrierName.toLowerCase())))
      .limit(1);
    if (!rows.length) return [];
    const raw = rows[0].cities;
    return Array.isArray(raw) ? (raw as string[]) : [];
  }

  async upsertCarrierCities(storeId: number, carrierName: string, accountId: number | null, cities: string[]): Promise<void> {
    const name = carrierName.toLowerCase();
    const existing = await db.select({ id: carrierCities.id }).from(carrierCities)
      .where(and(eq(carrierCities.storeId, storeId), eq(carrierCities.carrierName, name)))
      .limit(1);

    if (existing.length > 0) {
      await db.update(carrierCities)
        .set({ cities: cities as any, cityCount: cities.length, accountId, syncedAt: new Date() })
        .where(and(eq(carrierCities.storeId, storeId), eq(carrierCities.carrierName, name)));
    } else {
      await db.insert(carrierCities).values({
        storeId,
        carrierName: name,
        accountId,
        cities: cities as any,
        cityCount: cities.length,
        syncedAt: new Date(),
      });
    }
  }

  // ── Ameex city ID mapping (name → numeric ID) ────────────────────────────
  // Ameex's shipment API requires city as a numeric ID, not a name string.
  // This table is populated by "Synchroniser les villes" on the Ameex account.

  async upsertAmeexCities(storeId: number, cities: { externalId: string; name: string; nameNorm: string }[]): Promise<void> {
    if (!cities.length) return;
    // Replace all rows for this store with fresh data from the sync
    await db.delete(ameexCities).where(eq(ameexCities.storeId, storeId));
    await db.insert(ameexCities).values(
      cities.map(c => ({ storeId, externalId: c.externalId, name: c.name, nameNorm: c.nameNorm }))
    );
  }

  async getAmeexCityId(storeId: number, cityName: string): Promise<string | null> {
    if (!(cityName || "").trim()) return null;
    const cities = await db.select().from(ameexCities)
      .where(eq(ameexCities.storeId, storeId));
    return matchCityId(cities, cityName);
  }

  // ── Express Coursier city ID mapping (name → numeric ID) ─────────────────
  // EC's shipment API requires the 'city' field to be a numeric ID, not a name.
  // This table is populated by "Synchroniser les villes" on the EC account,
  // which fetches the official id→name map from the EC cities endpoint.

  async upsertExpressCoursierCities(storeId: number, cities: { externalId: string; name: string; nameNorm: string }[]): Promise<void> {
    if (!cities.length) return;
    // Replace all rows for this store with fresh data from the sync.
    // Wrapped in a transaction so a concurrent ship never observes zero rows
    // between the delete and the insert (which would wrongly fail-fast).
    await db.transaction(async (tx) => {
      await tx.delete(expressCoursierCities).where(eq(expressCoursierCities.storeId, storeId));
      await tx.insert(expressCoursierCities).values(
        cities.map(c => ({ storeId, externalId: c.externalId, name: c.name, nameNorm: c.nameNorm }))
      );
    });
  }

  async resolveExpressCoursierCityId(storeId: number, cityName: string): Promise<string | null> {
    if (!(cityName || "").trim()) return null;
    // Fetch the full synced city list once and match in-memory — this lets us
    // apply alias resolution (Arabic ↔ Latin), token-based matching, and
    // startsWith matching, none of which are practical as SQL LIKE queries.
    const cities = await db.select().from(expressCoursierCities)
      .where(eq(expressCoursierCities.storeId, storeId));
    // Not found → matchCityId returns null. The caller MUST fail fast — never
    // send the city name, which EC rejects ("Ville invalide").
    return matchCityId(cities, cityName);
  }

  // ── Ozon Express city ID mapping (name → numeric ID) ─────────────────────
  // Ozon Express's add-parcel API requires 'parcel-city' to be a numeric ID,
  // not a name. Populated by "Synchroniser les villes" on the Ozon account,
  // which fetches the official id→name map from GET /cities.

  async upsertOzonExpressCities(storeId: number, cities: { externalId: string; name: string; nameNorm: string }[]): Promise<void> {
    if (!cities.length) return;
    // Replace all rows for this store with fresh data — wrapped in a transaction
    // so a concurrent ship never observes zero rows between delete and insert.
    await db.transaction(async (tx) => {
      await tx.delete(ozonExpressCities).where(eq(ozonExpressCities.storeId, storeId));
      await tx.insert(ozonExpressCities).values(
        cities.map(c => ({ storeId, externalId: c.externalId, name: c.name, nameNorm: c.nameNorm }))
      );
    });
  }

  async resolveOzonExpressCityId(storeId: number, cityName: string): Promise<string | null> {
    if (!(cityName || "").trim()) return null;
    // Never use a partial match here: Ozon city IDs can designate distinct
    // neighbourhoods inside the same metropolitan area.
    const cities = await db.select().from(ozonExpressCities)
      .where(eq(ozonExpressCities.storeId, storeId));
    return matchCityId(cities, cityName);
  }

  // ── Vitipsexpress city abbr mapping (name → abbr) ────────────────────────
  // Vitipsexpress requires 'city' = abbr (e.g. "Casablanca"), not the full
  // uppercase name (e.g. "CASABLANCA"). externalId stores the abbr.

  async upsertVitipsCities(storeId: number, cities: { externalId: string; name: string; nameNorm: string }[]): Promise<void> {
    if (!cities.length) return;
    await db.delete(vitipsCities).where(eq(vitipsCities.storeId, storeId));
    await db.insert(vitipsCities).values(
      cities.map(c => ({ storeId, externalId: c.externalId, name: c.name, nameNorm: c.nameNorm }))
    );
  }

  async getVitipsCityAbbr(storeId: number, cityName: string): Promise<string | null> {
    if (!(cityName || "").trim()) return null;
    const cities = await db.select().from(vitipsCities)
      .where(eq(vitipsCities.storeId, storeId));
    // Vitips externalId is the API abbreviation (for example "Casablanca"),
    // not a numeric city ID. Keep the matcher strict and unambiguous while
    // allowing this official text value.
    return matchCityId(cities, cityName, false);
  }

  // ── Waselex city referential (global, seeded from official Excel) ────────
  // Retourne { cityId, deliveryFee (centimes) } ou null si aucun match fiable.
  // En cas de non-match, le caller envoie `city` (nom texte) en fallback —
  // ne JAMAIS bloquer la commande sur la résolution de ville Waselex.
  /**
   * Replace the Nearya region table with a freshly fetched list.
   * Their region ids are opaque strings, so externalId is text.
   */
  async upsertNearyaRegions(regions: Array<{ id: string; name: string }>): Promise<number> {
    if (!regions.length) return 0;
    const norm = (v: string) => (v || "").toLowerCase().trim()
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    let n = 0;
    for (const r of regions) {
      if (!r.id || !r.name) continue;
      await db.insert(nearyaRegions)
        .values({ externalId: r.id, name: r.name, nameNorm: norm(r.name) })
        .onConflictDoUpdate({
          target: nearyaRegions.externalId,
          set: { name: r.name, nameNorm: norm(r.name) },
        });
      n++;
    }
    return n;
  }

  /**
   * Resolve a customer city onto a Nearya region id. Strict matching only —
   * with a fuzzy match a parcel would simply be delivered to the wrong city.
   * Unresolved returns null and the caller refuses the shipment with a clear
   * message rather than guessing.
   */
  async resolveNearyaRegion(cityName: string): Promise<{ regionId: string; name: string } | null> {
    if (!(cityName || "").trim()) return null;
    const norm = (cityName || "").toLowerCase().trim()
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const rows = await db.select().from(nearyaRegions).where(eq(nearyaRegions.nameNorm, norm));
    if (rows.length === 1) return { regionId: rows[0].externalId, name: rows[0].name };

    const key = normalizeCityKey(cityName);
    if (!key) return null;
    const aliasKey = resolveCityAlias(key);
    const all = await db.select().from(nearyaRegions);
    const exact = all.find(c =>
      normalizeCityKey(c.name) === key || normalizeCityKey(c.name) === aliasKey ||
      c.nameNorm === key || c.nameNorm === aliasKey
    );
    return exact ? { regionId: exact.externalId, name: exact.name } : null;
  }

  async resolveWaselexCity(cityName: string): Promise<{ cityId: number; name: string; deliveryFee: number } | null> {
    if (!(cityName || "").trim()) return null;
    const norm = (cityName || "").toLowerCase().trim()
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const rows = await db.select().from(waselexCities).where(eq(waselexCities.nameNorm, norm));
    if (rows.length === 1) {
      return { cityId: rows[0].externalId, name: rows[0].name, deliveryFee: rows[0].deliveryFee };
    }
    // Match STRICT uniquement (clé normalisée + alias marocains connus) — pas de
    // fuzzy/contains : avec 1480 villes, un faux positif expédierait le colis
    // dans la mauvaise ville. Non résolu ⇒ le caller envoie le nom texte.
    const key = normalizeCityKey(cityName);
    if (!key) return null;
    const aliasKey = resolveCityAlias(key);
    const all = await db.select().from(waselexCities);
    const exact = all.find(c =>
      normalizeCityKey(c.name) === key || normalizeCityKey(c.name) === aliasKey ||
      c.nameNorm === key || c.nameNorm === aliasKey
    );
    if (exact) return { cityId: exact.externalId, name: exact.name, deliveryFee: exact.deliveryFee };
    return null;
  }

  // ── Per-city delivery pricing ─────────────────────────────────────────────
  // Used for carriers that don't expose a per-city cost via API (Express
  // Coursier has no such endpoint). priceDh is stored in CENTIMES (×100).

  async getCarrierCityPricing(storeId: number, carrierName: string) {
    return db.select().from(carrierCityPricing)
      .where(and(
        eq(carrierCityPricing.storeId, storeId),
        eq(carrierCityPricing.carrierName, carrierName),
      ));
  }

  // Returns price in centimes, or null if city is not in the table.
  async getCarrierCityPrice(storeId: number, carrierName: string, cityRaw: string): Promise<number | null> {
    const norm = normalizeCityKey(cityRaw || "");
    if (!norm) return null;
    const [row] = await db.select().from(carrierCityPricing)
      .where(and(
        eq(carrierCityPricing.storeId, storeId),
        eq(carrierCityPricing.carrierName, carrierName),
        eq(carrierCityPricing.cityNorm, norm),
      ));
    return row ? row.priceDh : null;
  }

  // Returns all orders for a store where carrierName or shippingProvider matches
  // any alias of the given carrier (e.g. "expresscoursier", "express coursier", "olivraison").
  async getOrdersByStoreAndCarrier(storeId: number, carrier: string): Promise<OrderWithDetails[]> {
    const aliases: Record<string, string[]> = {
      expresscoursier: ["expresscoursier", "express coursier", "olivraison"],
      digylog: ["digylog"],
      ameex: ["ameex"],
      "ozon express": ["ozon express", "ozonexpress"],
    };
    const norm = carrier.toLowerCase().replace(/\s+/g, "");
    const key = Object.keys(aliases).find(k => k.replace(/\s+/g, "") === norm) || carrier.toLowerCase();
    const list = aliases[key] || [carrier.toLowerCase()];

    const all = await this.getOrdersByStore(storeId);
    return all.filter((o: any) => {
      const cn = (o.carrierName || "").toLowerCase();
      const sp = (o.shippingProvider || "").toLowerCase();
      return list.some(a => cn.includes(a) || sp.includes(a));
    });
  }

  async upsertCarrierCityPrice(storeId: number, carrierName: string, cityName: string, priceDh: number, source = "manual"): Promise<void> {
    const norm = normalizeCityKey(cityName);
    const existing = await db.select().from(carrierCityPricing)
      .where(and(
        eq(carrierCityPricing.storeId, storeId),
        eq(carrierCityPricing.carrierName, carrierName),
        eq(carrierCityPricing.cityNorm, norm),
      ));
    if (existing.length) {
      await db.update(carrierCityPricing)
        .set({ priceDh, cityName, source, updatedAt: new Date() })
        .where(eq(carrierCityPricing.id, existing[0].id));
    } else {
      await db.insert(carrierCityPricing)
        .values({ storeId, carrierName, cityName, cityNorm: norm, priceDh, source });
    }
  }

  /**
   * Smart dispatch: find the best carrier account for an order.
   * Priority:
   *   1. Active account with assignmentRule = 'city' that covers the order's city
   *   2. Active account with assignmentRule = 'default' (or isDefault = 1)
   *   3. Fall back to legacy storeIntegrations entry
   */
  async getAccountForShipping(
    storeId: number,
    provider: string,
    city?: string,
  ): Promise<{ apiKey: string; apiSecret?: string; apiUrl?: string; carrierStoreName?: string; digylogStoreName?: string; digylogNetworkId?: number } | null> {
    const accounts = await this.getCarrierAccounts(storeId, provider);
    const active   = accounts.filter(a => a.isActive === 1);

    const pickFields = (a: typeof active[0]) => {
      const s = (a.settings as any) || {};
      // Debug: log exactly what's in settings so we can trace any disconnect
      console.log(`[DIGYLOG-SETTINGS] account #${a.id} settings=${JSON.stringify(s)} carrierStoreName="${a.carrierStoreName ?? ''}"`);
      // digylogNetworkId: prefer new key, fall back to old key written by ConnectModal
      const resolvedNetworkId = s.digylogNetworkId
        ? Number(s.digylogNetworkId)
        : s.networkId
          ? Number(s.networkId)
          : 1;
      // digylogStoreName: prefer settings key, fall back to DB column
      const resolvedDigylogStore = s.digylogStoreName ?? a.carrierStoreName ?? undefined;
      return {
        id:               a.id,
        settings:         s,
        apiKey:           a.apiKey,
        apiSecret:        a.apiSecret        ?? undefined,
        apiUrl:           a.apiUrl           ?? undefined,
        carrierStoreName: a.carrierStoreName  ?? s.digylogStoreName ?? undefined,
        digylogStoreName: resolvedDigylogStore,
        digylogNetworkId: resolvedNetworkId,
      };
    };

    // 1. Try city-based routing
    if (city && active.length > 0) {
      const cityAcct = active.find(a => {
        if (a.assignmentRule !== 'city') return false;
        try {
          const cities: string[] = JSON.parse(a.assignmentData || '[]');
          return cities.some(c => c.toLowerCase() === city.toLowerCase());
        } catch { return false; }
      });
      if (cityAcct) return pickFields(cityAcct);
    }

    // 2. Default account
    const defaultAcct = active.find(a => a.isDefault === 1) || active.find(a => a.assignmentRule === 'default') || active[0];
    if (defaultAcct) return pickFields(defaultAcct);

    // 3. Fallback to legacy storeIntegrations
    const legacy = await this.getIntegrationByProvider(storeId, provider);
    if (legacy) {
      try {
        const creds = JSON.parse(legacy.credentials || '{}');
        if (creds.apiKey) return creds;
      } catch {}
    }

    // 4. Env-var fallback — for Digylog/EcoTrack, use Railway variable if DB has no entry
    const providerNorm = provider.toLowerCase().replace(/[\s\-]/g, "");
    const isDigylogLike = providerNorm.includes("digylog") || providerNorm.includes("ecotrack");
    if (isDigylogLike && process.env.DIGYLOG_API_KEY) {
      console.log(`[CARRIER-KEY] Digylog key not found in DB for store ${storeId} — falling back to DIGYLOG_API_KEY env var.`);
      return { apiKey: process.env.DIGYLOG_API_KEY };
    }

    return null;
  }

  async getIntegrationsByStore(storeId: number, type?: string): Promise<StoreIntegration[]> {
    if (type) {
      return await db.select().from(storeIntegrations)
        .where(and(eq(storeIntegrations.storeId, storeId), eq(storeIntegrations.type, type)))
        .orderBy(desc(storeIntegrations.createdAt));
    }
    return await db.select().from(storeIntegrations)
      .where(eq(storeIntegrations.storeId, storeId))
      .orderBy(desc(storeIntegrations.createdAt));
  }

  async getAllActiveIntegrationsByProvider(provider: string): Promise<StoreIntegration[]> {
    return await db.select().from(storeIntegrations)
      .where(and(eq(storeIntegrations.provider, provider), eq(storeIntegrations.isActive, 1)));
  }

  async getIntegration(id: number): Promise<StoreIntegration | undefined> {
    const [integration] = await db.select().from(storeIntegrations).where(eq(storeIntegrations.id, id));
    return integration;
  }

  async getIntegrationByProvider(storeId: number, provider: string, magasinId?: number): Promise<StoreIntegration | undefined> {
    const conditions: any[] = [eq(storeIntegrations.storeId, storeId), eq(storeIntegrations.provider, provider)];
    if (magasinId) conditions.push(eq(storeIntegrations.magasinId, magasinId));
    const [integration] = await db.select().from(storeIntegrations).where(and(...conditions));
    return integration;
  }

  async getIntegrationByWebhookKey(webhookKey: string): Promise<StoreIntegration | undefined> {
    // Normalize to lowercase on both sides for case-insensitive matching
    const normKey = webhookKey.trim().toLowerCase();
    const [integration] = await db.select().from(storeIntegrations)
      .where(sql`LOWER(${storeIntegrations.webhookKey}) = ${normKey}`);
    return integration;
  }

  async getIntegrationsByProvider(provider: string, storeIds: number[]): Promise<StoreIntegration[]> {
    if (!storeIds.length) return [];
    return await db.select().from(storeIntegrations)
      .where(and(eq(storeIntegrations.provider, provider), inArray(storeIntegrations.storeId, storeIds)))
      .orderBy(desc(storeIntegrations.createdAt));
  }

  async incrementIntegrationOrdersCount(id: number): Promise<void> {
    await db.update(storeIntegrations)
      .set({ ordersCount: sql`COALESCE(${storeIntegrations.ordersCount}, 0) + 1` })
      .where(eq(storeIntegrations.id, id));
  }

  async createIntegration(data: InsertIntegration): Promise<StoreIntegration> {
    const [created] = await db.insert(storeIntegrations).values(data).returning();
    return created;
  }

  async updateIntegration(id: number, data: Partial<InsertIntegration>): Promise<StoreIntegration | undefined> {
    const [updated] = await db.update(storeIntegrations)
      .set(data)
      .where(eq(storeIntegrations.id, id))
      .returning();
    return updated;
  }

  async deleteIntegration(id: number): Promise<void> {
    await db.update(integrationLogs)
      .set({ integrationId: null })
      .where(eq(integrationLogs.integrationId, id));
    await db.delete(storeIntegrations).where(eq(storeIntegrations.id, id));
  }

  async getIntegrationLogs(storeId: number, limit = 100): Promise<IntegrationLog[]> {
    return await db.select().from(integrationLogs)
      .where(eq(integrationLogs.storeId, storeId))
      .orderBy(desc(integrationLogs.createdAt))
      .limit(limit);
  }

  async createIntegrationLog(data: InsertIntegrationLog): Promise<IntegrationLog> {
    const [created] = await db.insert(integrationLogs).values(data).returning();
    return created;
  }

  async clearIntegrationLogsByProvider(storeId: number, provider: string): Promise<void> {
    const p = (provider || "").toLowerCase().trim();
    await db.delete(integrationLogs).where(and(
      eq(integrationLogs.storeId, storeId),
      sql`lower(${integrationLogs.provider}) = ${p}`
    ));
  }

  async updateOrderShipping(orderId: number, trackingNumber: string, labelLink: string | null, shippingProvider: string): Promise<Order | undefined> {
    const [updated] = await db.update(orders)
      .set({ trackNumber: trackingNumber, labelLink, shippingProvider, carrierName: shippingProvider })
      .where(eq(orders.id, orderId))
      .returning();
    return updated;
  }

  async getOrderByNumber(storeId: number, orderNumber: string): Promise<Order | undefined> {
    const [order] = await db.select().from(orders)
      .where(and(eq(orders.storeId, storeId), eq(orders.orderNumber, orderNumber)));
    return order;
  }

  async getOrderByTrackingNumber(storeId: number, trackingNumber: string): Promise<Order | undefined> {
    // Case-insensitive match: Digylog may send 'saf014eat' when stored as 'SAF014EAT'
    const [order] = await db.select().from(orders)
      .where(and(
        eq(orders.storeId, storeId),
        sql`lower(${orders.trackNumber}) = lower(${trackingNumber})`
      ));
    return order;
  }

  async getOrderByTrackingNumberAnyStore(trackingNumber: string): Promise<Order | undefined> {
    // Cross-store fallback: used when the webhook URL has the wrong storeId.
    // Searches ALL stores — case-insensitive on track_number.
    const [order] = await db.select().from(orders)
      .where(sql`lower(${orders.trackNumber}) = lower(${trackingNumber})`);
    return order;
  }

  async getOrderByOrderNumberAnyStore(orderNumber: string): Promise<Order | undefined> {
    // Cross-store lookup by orderNumber — used by the Ameex webhook to correlate
    // a TJG-{orderNumber} ref before the real tracking number arrives.
    const [order] = await db.select().from(orders)
      .where(eq(orders.orderNumber, orderNumber))
      .limit(1);
    return order;
  }

  async getOrdersForFeeBackfill(storeId: number, provider: string): Promise<Order[]> {
    return db.select().from(orders)
      .where(and(
        eq(orders.storeId, storeId),
        inArray(orders.status, ['delivered', 'Retour Recu', 'refused']),
        sql`${orders.trackNumber} IS NOT NULL AND ${orders.trackNumber} != ''`,
        or(isNull(orders.shippingCost), eq(orders.shippingCost, 0)),
        or(
          sql`lower(${orders.shippingProvider}) = lower(${provider})`,
          sql`lower(${orders.carrierName}) = lower(${provider})`,
        ),
      ))
      .limit(200);
  }

  async getOzonOrdersToReconcile(storeId: number): Promise<Order[]> {
    // Selects Ozon orders that need reconciliation:
    //   • non-final orders (still in transit) — status update may be inferred from parcel-info price fields
    //   • final orders (delivered/Retour Recu/refused) missing their shipping fee
    // Ozon orders are identified by shippingProvider/carrierName = 'ozonexpress' OR trackNumber starting with 'TG-'
    return db.select().from(orders)
      .where(and(
        eq(orders.storeId, storeId),
        sql`${orders.trackNumber} IS NOT NULL AND ${orders.trackNumber} != ''`,
        or(
          sql`lower(${orders.shippingProvider}) = 'ozonexpress'`,
          sql`lower(${orders.carrierName}) = 'ozonexpress'`,
          sql`${orders.trackNumber} LIKE 'TG-%'`,
        ),
        or(
          // Non-final: status update may arrive via parcel-info
          sql`${orders.status} NOT IN ('delivered', 'Retour Recu', 'refused', 'annule')`,
          // Final but fee still missing
          and(
            inArray(orders.status, ['delivered', 'Retour Recu', 'refused']),
            or(isNull(orders.shippingCost), eq(orders.shippingCost, 0)),
          ),
        ),
      ))
      .limit(300);
  }

  async getAllCarrierAccountsByProvider(provider: string): Promise<CarrierAccount[]> {
    return db.select().from(carrierAccounts)
      .where(sql`lower(${carrierAccounts.carrierName}) = lower(${provider})`);
  }

  async updateOrder(id: number, data: Partial<InsertOrder>, actorId?: number | null): Promise<Order | undefined> {
    // Stamp last_action_at / last_action_by ONLY for human-driven mutations
    // (route handler passes actorId = req.user.id). Webhooks / sync jobs /
    // auto-confirmation omit it so they don't pollute the daily action count.
    const setPayload: Record<string, any> = { ...data, updatedAt: new Date() };
    if (actorId != null) {
      setPayload.lastActionAt = new Date();
      setPayload.lastActionBy = actorId;
    }
    // ── Auto-populate pickupDate on ship transition ─────────────────────
    // Same rule as updateOrderStatus: whenever this generic update moves an
    // order into a shipped status (or writes a tracking number — the other
    // reliable "just shipped" signal), stamp pickupDate = now() UNLESS one
    // is already set. COALESCE guarantees we never overwrite an existing
    // value, so later unrelated updates on an already-shipped order are safe.
    const nextStatus = (data as any).status as string | undefined;
    const isShipTransition = (nextStatus && SHIPPED_STATUS_SET.has(nextStatus)) || !!(data as any).trackNumber;
    if (isShipTransition) {
      setPayload.pickupDate = sql`COALESCE(${orders.pickupDate}, ${new Date()})`;
    }
    const [updated] = await db.update(orders).set(setPayload).where(eq(orders.id, id)).returning();
    return updated;
  }

  async updateProduct(id: number, data: Partial<InsertProduct>): Promise<Product | undefined> {
    const [updated] = await db.update(products).set(data).where(eq(products.id, id)).returning();
    return updated;
  }

  async deleteProduct(id: number): Promise<void> {
    await db.transaction(async (tx) => {
      await tx.delete(adCampaignProductMap).where(eq(adCampaignProductMap.productId, id));
      await tx.delete(adSpend).where(eq(adSpend.productId, id));
      await tx.delete(adSpendTracking).where(eq(adSpendTracking.productId, id));
      await tx.delete(agentProducts).where(eq(agentProducts.productId, id));
      await tx.delete(stockLogs).where(eq(stockLogs.productId, id));
      await tx.delete(stockMovements).where(eq(stockMovements.productId, id));
      await tx.delete(productVariants).where(eq(productVariants.productId, id));
      await tx.delete(products).where(eq(products.id, id));
    });
  }

  async archiveProduct(id: number): Promise<void> {
    await db.update(products).set({ archivedAt: new Date() } as any).where(eq(products.id, id));
  }

  async getProductUsage(storeId: number, productId: number): Promise<{ ordersCount: number; deliveredCount: number; inStockOrders: number; totalRevenue: number }> {
    const items = await db.select({ orderId: orderItems.orderId })
      .from(orderItems)
      .where(eq(orderItems.productId, productId));
    if (items.length === 0) return { ordersCount: 0, deliveredCount: 0, inStockOrders: 0, totalRevenue: 0 };
    const orderIds = Array.from(new Set(items.map(i => i.orderId)));
    const ordersList = await db.select().from(orders)
      .where(and(eq(orders.storeId, storeId), inArray(orders.id, orderIds)));
    const deliveredCount = ordersList.filter(o => /livr/i.test(String(o.status || ""))).length;
    const inStockOrders = ordersList.filter(o => !/livr|annul|retour/i.test(String(o.status || ""))).length;
    const totalRevenue = ordersList
      .filter(o => /livr/i.test(String(o.status || "")))
      .reduce((sum, o) => sum + (Number(o.totalPrice) || 0), 0);
    return { ordersCount: ordersList.length, deliveredCount, inStockOrders, totalRevenue };
  }

  async bulkDeleteProducts(storeId: number, productIds: number[], force: boolean): Promise<{ deleted: number; archived: number; skipped: number; errors: any[] }> {
    const results = { deleted: 0, archived: 0, skipped: 0, errors: [] as any[] };
    for (const id of productIds) {
      try {
        const product = await this.getProduct(id);
        if (!product || product.storeId !== storeId) { results.skipped += 1; continue; }
        const usage = await this.getProductUsage(storeId, id);
        if (usage.ordersCount > 0) {
          if (force) { await this.archiveProduct(id); results.archived += 1; }
          else { results.skipped += 1; }
        } else {
          await this.deleteProduct(id); results.deleted += 1;
        }
      } catch (err: any) {
        results.errors.push({ id, message: err.message });
      }
    }
    return results;
  }

  async getProductsWithoutOrders(storeId: number): Promise<any[]> {
    const allProducts = await db.select().from(products)
      .where(and(eq(products.storeId, storeId), sql`${products.archivedAt} IS NULL`));
    if (allProducts.length === 0) return [];
    const productIds = allProducts.map(p => p.id);
    const usedItems = await db.selectDistinct({ productId: orderItems.productId })
      .from(orderItems)
      .where(and(inArray(orderItems.productId, productIds), sql`${orderItems.productId} IS NOT NULL`));
    const usedIds = new Set(usedItems.map(i => i.productId));
    return allProducts.filter(p => !usedIds.has(p.id));
  }

  async getDuplicateProducts(storeId: number): Promise<any[]> {
    const allProducts = await db.select().from(products)
      .where(and(eq(products.storeId, storeId), sql`${products.archivedAt} IS NULL`))
      .orderBy(desc(products.createdAt));
    const normName = (s: string) => (s || "").toLowerCase()
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
    const groups: Record<string, typeof allProducts> = {};
    for (const p of allProducts) {
      const key = normName(p.name);
      (groups[key] ||= []).push(p);
    }
    const dupes: any[] = [];
    for (const items of Object.values(groups)) {
      if (items.length >= 2) {
        for (let i = 1; i < items.length; i++) {
          dupes.push({ ...items[i], duplicateGroup: normName(items[i].name), keepId: items[0].id });
        }
      }
    }
    return dupes;
  }

  // Same grouping as getDuplicateProducts, but returns full groups (every
  // member, not just the flagged-as-extra ones) with enough per-product
  // activity signal (linked order items, ledger movement rows, current
  // stock) for an admin to pick which duplicate is the REAL one — e.g. a
  // catalog can have two products both literally named "pistolet 2b" where
  // resolveProductId's ambiguity guard then refuses to link ANY order to
  // either of them (see @shared /server/services/variants.ts SAFETY RULES),
  // silently orphaning otherwise-correct order links. Merging down to one
  // canonical product per name is the actual fix, not re-running the linker.
  async getDuplicateProductGroups(storeId: number): Promise<any[]> {
    const allProducts = await db.select().from(products)
      .where(and(eq(products.storeId, storeId), sql`${products.archivedAt} IS NULL`))
      .orderBy(desc(products.createdAt));
    const normName = (s: string) => (s || "").toLowerCase()
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
    const groups: Record<string, typeof allProducts> = {};
    for (const p of allProducts) {
      const key = normName(p.name);
      (groups[key] ||= []).push(p);
    }
    const result: any[] = [];
    for (const [key, items] of Object.entries(groups)) {
      if (items.length < 2) continue;
      const productIds = items.map(p => p.id);
      const itemCounts = await db.select({ productId: orderItems.productId, count: sql<number>`COUNT(*)` })
        .from(orderItems).where(inArray(orderItems.productId, productIds)).groupBy(orderItems.productId);
      const movCounts = await db.select({ productId: stockMovements.productId, count: sql<number>`COUNT(*)` })
        .from(stockMovements).where(inArray(stockMovements.productId, productIds)).groupBy(stockMovements.productId);
      const itemCountByPid = new Map(itemCounts.map(r => [r.productId, Number(r.count)]));
      const movCountByPid = new Map(movCounts.map(r => [r.productId, Number(r.count)]));
      result.push({
        key,
        candidates: items.map(p => ({
          id: p.id,
          name: p.name,
          sku: p.sku,
          stock: p.stock,
          createdAt: p.createdAt,
          ordersLinked: itemCountByPid.get(p.id) ?? 0,
          movementsCount: movCountByPid.get(p.id) ?? 0,
        })),
      });
    }
    return result;
  }

  // Merge `mergeIds` into `keepId`: re-points every order_item and
  // stock_movements row (and reparents any product_variants) from the
  // duplicates onto the keeper, recalculates the keeper's stock (and any
  // moved variants' stock) from the ledger, then ARCHIVES the duplicates
  // (never hard-deletes — see the destructive-delete discussion elsewhere;
  // archiving keeps everything recoverable if something about the merge
  // needs manual review afterwards). All-or-nothing in one transaction.
  async mergeDuplicateProducts(storeId: number, keepId: number, mergeIds: number[]): Promise<{ itemsMoved: number; movementsMoved: number; variantsMoved: number; newStock: number }> {
    let itemsMoved = 0, movementsMoved = 0, variantsMoved = 0;
    await db.transaction(async (tx) => {
      for (const mergeId of mergeIds) {
        if (mergeId === keepId) continue;
        const movedItems = await tx.update(orderItems).set({ productId: keepId } as any)
          .where(eq(orderItems.productId, mergeId)).returning({ id: orderItems.id });
        itemsMoved += movedItems.length;

        const movedMovs = await tx.update(stockMovements).set({ productId: keepId } as any)
          .where(and(eq(stockMovements.productId, mergeId), eq(stockMovements.storeId, storeId))).returning({ id: stockMovements.id });
        movementsMoved += movedMovs.length;

        const movedVariants = await tx.update(productVariants).set({ productId: keepId } as any)
          .where(eq(productVariants.productId, mergeId)).returning({ id: productVariants.id });
        variantsMoved += movedVariants.length;

        await tx.update(products).set({ archivedAt: new Date() } as any)
          .where(and(eq(products.id, mergeId), eq(products.storeId, storeId)));
      }

      // Recalculate the keeper's stock from the ledger (parent-level rows only)
      const [{ parentTotal }] = await tx
        .select({ parentTotal: sql<number>`COALESCE(SUM(${stockMovements.quantity}), 0)` })
        .from(stockMovements)
        .where(and(eq(stockMovements.productId, keepId), sql`${stockMovements.variantId} IS NULL`));
      await tx.update(products).set({ stock: Number(parentTotal) } as any)
        .where(and(eq(products.id, keepId), eq(products.storeId, storeId)));

      // Recalculate stock for every variant now under the keeper
      const keeperVariants = await tx.select({ id: productVariants.id })
        .from(productVariants).where(eq(productVariants.productId, keepId));
      for (const v of keeperVariants) {
        const [{ variantTotal }] = await tx
          .select({ variantTotal: sql<number>`COALESCE(SUM(${stockMovements.quantity}), 0)` })
          .from(stockMovements)
          .where(and(eq(stockMovements.productId, keepId), eq(stockMovements.variantId, v.id)));
        await tx.update(productVariants).set({ stock: Number(variantTotal) } as any).where(eq(productVariants.id, v.id));
      }
    });

    const [finalProduct] = await db.select({ stock: products.stock }).from(products).where(eq(products.id, keepId));
    return { itemsMoved, movementsMoved, variantsMoved, newStock: finalProduct?.stock ?? 0 };
  }

  async getArchivedProducts(storeId: number): Promise<any[]> {
    return await db.select().from(products)
      .where(and(eq(products.storeId, storeId), sql`${products.archivedAt} IS NOT NULL`))
      .orderBy(desc(products.archivedAt));
  }

  async getCsvProfitReports(storeId: number): Promise<CsvProfitReport[]> {
    return await db.select().from(csvProfitReports)
      .where(eq(csvProfitReports.storeId, storeId))
      .orderBy(desc(csvProfitReports.createdAt));
  }

  async getCsvProfitReport(id: number, storeId: number): Promise<CsvProfitReport | undefined> {
    const [r] = await db.select().from(csvProfitReports)
      .where(and(eq(csvProfitReports.id, id), eq(csvProfitReports.storeId, storeId)));
    return r;
  }

  async createCsvProfitReport(data: InsertCsvProfitReport): Promise<CsvProfitReport> {
    const [r] = await db.insert(csvProfitReports).values(data).returning();
    return r;
  }

  async updateCsvProfitReport(id: number, storeId: number, data: Partial<InsertCsvProfitReport>): Promise<CsvProfitReport | undefined> {
    const [r] = await db.update(csvProfitReports)
      .set({ ...data, updatedAt: new Date() })
      .where(and(eq(csvProfitReports.id, id), eq(csvProfitReports.storeId, storeId)))
      .returning();
    return r;
  }

  async deleteCsvProfitReport(id: number, storeId: number): Promise<void> {
    await db.delete(csvProfitReports)
      .where(and(eq(csvProfitReports.id, id), eq(csvProfitReports.storeId, storeId)));
  }

  async getProductsWithVariants(storeId: number): Promise<ProductWithVariants[]> {
    const allProducts = await db.select().from(products)
      .where(eq(products.storeId, storeId))
      .orderBy(desc(products.createdAt));
    const result: ProductWithVariants[] = [];
    for (const p of allProducts) {
      const variants = await db.select().from(productVariants)
        .where(eq(productVariants.productId, p.id));
      result.push({ ...p, variants });
    }
    return result;
  }

  async createProductWithVariants(product: InsertProduct, variants: InsertProductVariant[]): Promise<ProductWithVariants> {
    const [newProduct] = await db.insert(products).values(product).returning();
    const createdVariants: ProductVariant[] = [];
    for (const v of variants) {
      const [nv] = await db.insert(productVariants).values({ ...v, productId: newProduct.id, storeId: newProduct.storeId }).returning();
      createdVariants.push(nv);
    }
    return { ...newProduct, variants: createdVariants };
  }

  async getVariantsByProduct(productId: number): Promise<ProductVariant[]> {
    return await db.select().from(productVariants).where(eq(productVariants.productId, productId));
  }

  async getInventoryStats(storeId: number): Promise<any> {
    const allProducts = await db.select().from(products).where(and(eq(products.storeId, storeId), isNull(products.archivedAt)));
    const activeProductIds = allProducts.map(p => p.id);
    const allVariants = activeProductIds.length === 0 ? [] : await db.select().from(productVariants)
      .where(and(eq(productVariants.storeId, storeId), inArray(productVariants.productId, activeProductIds)));

    const totalProducts = allProducts.length;
    const totalVariants = allVariants.length;

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const newProducts = allProducts.filter(p => p.createdAt && new Date(p.createdAt) >= startOfMonth).length;

    // Pull every stock movement for this store's products in one query,
    // joined with the owning order's live status, and group by product.
    // This single ledger now backs "Reçu", "Sortie (Livrées)" AND "En
    // cours" so none of the three can drift apart from what actually
    // moved physical stock.
    const productIds = allProducts.map(p => p.id);
    const allMovements = productIds.length === 0
      ? []
      : await db.select({
          id: stockMovements.id,
          productId: stockMovements.productId,
          type: stockMovements.type,
          quantity: stockMovements.quantity,
          orderId: stockMovements.orderId,
          createdAt: stockMovements.createdAt,
          orderStatus: orders.status,
        })
          .from(stockMovements)
          .leftJoin(orders, eq(stockMovements.orderId, orders.id))
          .where(and(
            eq(stockMovements.storeId, storeId),
            inArray(stockMovements.productId, productIds),
          ));
    const movementsByProduct = new Map<number, typeof allMovements>();
    for (const m of allMovements) {
      const list = movementsByProduct.get(m.productId);
      if (list) list.push(m); else movementsByProduct.set(m.productId, [m]);
    }

    const productStats = [];
    for (const p of allProducts) {
      const variants = allVariants.filter(v => v.productId === p.id);
      const totalStock = p.stock + variants.reduce((s, v) => s + v.stock, 0);
      
      // Cumulative: count all statuses reached after agent confirmation.
      // Subtractive definition (see @shared/order-status-sets) — every status
      // EXCEPT new/uncontacted/cancelled/no-answer counts as confirmed, so
      // carrier/transit statuses are never silently dropped from this count.
      const confirmedItems = await db.select({ qty: sql<number>`COALESCE(SUM(${orderItems.quantity}), 0)` })
        .from(orderItems)
        .innerJoin(orders, eq(orderItems.orderId, orders.id))
        .where(and(
          eq(orderItems.productId, p.id),
          eq(orders.storeId, storeId),
          notInArray(orders.status, NOT_CONFIRMED_STATUSES_ARRAY),
          notLike(orders.status, 'Pas de réponse%'),
        ));
      
      const totalOrderItems = await db.select({ qty: sql<number>`COALESCE(SUM(${orderItems.quantity}), 0)` })
        .from(orderItems)
        .innerJoin(orders, eq(orderItems.orderId, orders.id))
        .where(and(
          eq(orderItems.productId, p.id),
          eq(orders.storeId, storeId)
        ));

      const totalOrdered = Number(totalOrderItems[0]?.qty || 0);
      const totalConfirmedQty = Number(confirmedItems[0]?.qty || 0);

      // ── Reçu now comes from the stock_movements ledger ────────────────────
      // Sum of every 'restock' row (lifetime, never decreases). Going forward
      // every manual restock adds a row, so the cumulative number is correct
      // even when current_stock has been depleted to 0 and refilled multiple
      // times. The migration backfilled one row per product so day-1 values
      // match the old `available + sortie` formula.
      const productMovements = movementsByProduct.get(p.id) || [];
      const recu = productMovements
        .filter(m => m.type === 'restock')
        .reduce((s, m) => s + (m.quantity || 0), 0);
      const lastRestock = productMovements
        .filter(m => m.type === 'restock')
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];

      // ── Sortie (Livrées) & En cours now come from the same ledger ─────────
      // A physical departure is recorded exactly once per order — as type
      // 'shipped' at the first carrier transition, or as type 'delivered'
      // only if the order jumped straight there without an earlier shipped
      // status (see updateOrderStatus RULE 0.5 / RULE 1). So which bucket a
      // departure belongs in TODAY depends on the order's current status,
      // not on which of the two types got recorded:
      //   • order is delivered right now             → Sortie (Livrées)
      //   • order has a confirmed return ledger row   → neither (stock is back)
      //   • otherwise (still with the carrier — reporté, injoignable,
      //     "confirmé pas encore livré", any carrier sub-status)
      //                                                → En cours
      // This intentionally never enumerates raw carrier status strings (that
      // list is huge and grows with every new carrier — see the warning in
      // @shared/order-status-sets.ts); it only needs to know whether the
      // order is delivered and whether its return was ever physically
      // confirmed (stockMovements type='returned').
      const returnedOrderIds = new Set(
        productMovements
          .filter(m => m.type === 'returned' && m.orderId != null)
          .map(m => m.orderId as number)
      );
      let sortie = 0;
      let inTransit = 0;
      for (const m of productMovements) {
        if (m.type !== 'shipped' && m.type !== 'delivered') continue;
        // Deleting an order does not prove its physical stock came back.
        if (m.orderId != null && returnedOrderIds.has(m.orderId)) continue;
        const qty = Math.abs(m.quantity || 0);
        if (isDeliveredStatus(m.orderStatus)) sortie += qty;
        else inTransit += qty;
      }

      const confirmRate = totalOrdered > 0 ? Math.round(totalConfirmedQty / totalOrdered * 100) : 0;
      // deliverRate = Delivered / Confirmed (not total) — correct carrier-delivery formula
      const deliverRate = totalConfirmedQty > 0 ? Math.round(sortie / totalConfirmedQty * 100) : 0;

      // ── Disponible = Reçu + Ajustements manuels − Sortie (Livrées) − En cours ──
      // Pure ledger formula instead of reading products.stock directly — all
      // four inputs are ledger-derived, so this can never drift from what the
      // rest of this drawer/table shows. A return (stockMovements
      // type='returned') is already excluded from sortie/inTransit, so it
      // automatically flows back into Disponible the moment it's recorded —
      // no manual "Réparer" step needed.
      // IMPORTANT: manual stock edits from "Modifier le produit" record a
      // signed 'adjustment' movement for the delta (see PATCH
      // /api/products/:id) — without including it here, a manual correction
      // (e.g. 5 → 10) would be invisible to this formula, and the self-heal
      // below would silently overwrite products.stock right back to the
      // pre-edit value on the very next fetch.
      const adjustments = productMovements
        .filter(m => m.type === 'adjustment')
        .reduce((s, m) => s + (m.quantity || 0), 0);
      // Self-heal: for products with no real variants, the correction is
      // unambiguous (one stock number, one ledger) — write it back to
      // products.stock so every other part of the app that reads it directly
      // (order creation checks, Stock Bas/Rupture badges, etc.) benefits too.
      // Products WITH variants keep their per-variant stock untouched here —
      // distributing a whole-product ledger delta across variants would be a
      // guess, not a correction.
      const available = recu + adjustments - sortie - inTransit;
      if (variants.length === 0 && available !== p.stock) {
        db.update(products).set({ stock: available }).where(eq(products.id, p.id))
          .catch(err => console.error(`[Disponible self-heal] product ${p.id}:`, err.message));
      }

      productStats.push({
        id: p.id,
        name: p.name,
        sku: p.sku,
        imageUrl: p.imageUrl,
        costPrice: p.costPrice,
        sellingPrice: p.sellingPrice,
        description: p.description,
        reference: p.reference,
        ameexProductId: p.ameexProductId,
        hasVariants: p.hasVariants,
        baseStock: p.stock,
        settings: p.settings,
        descriptionDarija: p.descriptionDarija,
        aiFeatures: p.aiFeatures,
        ameexProductId: p.ameexProductId,
        stock: totalStock,
        variantCount: variants.length || 1,
        recu,
        sortie,
        inTransit,
        available,
        confirmRate,
        deliverRate,
        totalOrdered,
        totalConfirmed: totalConfirmedQty,
        totalDelivered: sortie,
        stockReel: available * p.costPrice,
        stockTotal: available * p.sellingPrice,
        storeName: '',
        lastRestockAt:  lastRestock?.createdAt ?? null,
        lastRestockQty: lastRestock?.quantity  ?? null,
      });
    }

    return {
      totalProducts,
      totalVariants,
      // Cards and rows use the same active catalog and available balance.
      totalQuantity: productStats.reduce((total, product) => total + product.available, 0),
      lowStock: productStats.filter(product => product.available > 0 && product.available < 10).length,
      outOfStock: productStats.filter(product => product.available <= 0).length,
      newProducts,
      productStats,
    };
  }

  async updateUser(id: number, data: { username?: string; email?: string; phone?: string | null; paymentType?: string; paymentAmount?: number; distributionMethod?: string; isActive?: number; isEmailVerified?: number; buyerCode?: string | null; password?: string }): Promise<User | undefined> {
    const [updated] = await db.update(users).set(data).where(eq(users.id, id)).returning();
    return updated;
  }

  async getMediaBuyerByCode(storeId: number, code: string): Promise<User | undefined> {
    const [buyer] = await db.select().from(users)
      .where(and(eq(users.storeId, storeId), eq(users.role, 'media_buyer'), eq(users.buyerCode, code)));
    return buyer;
  }

  async getMediaBuyerStats(storeId: number, mediaBuyerId: number, platform?: string, dateFrom?: string, dateTo?: string, city?: string, product?: string, campaign?: string): Promise<any> {
    // Get buyer's code for UTM fallback matching
    const [buyer] = await db.select({ buyerCode: users.buyerCode }).from(users).where(eq(users.id, mediaBuyerId));
    const buyerCode = buyer?.buyerCode;

    // Fetch by mediaBuyerId OR by UTM source pattern (CODE*%) for backward compatibility
    let allOrders = await db.select().from(orders)
      .where(and(
        eq(orders.storeId, storeId),
        buyerCode
          ? or(eq(orders.mediaBuyerId, mediaBuyerId), sql`${orders.utmSource} ILIKE ${buyerCode + '*%'}`)
          : eq(orders.mediaBuyerId, mediaBuyerId)
      ));
    if (platform && platform !== 'all') {
      allOrders = allOrders.filter(o => (o as any).trafficPlatform === platform);
    }
    if (dateFrom) {
      const from = new Date(dateFrom);
      allOrders = allOrders.filter(o => o.createdAt && new Date(o.createdAt) >= from);
    }
    if (dateTo) {
      const to = new Date(dateTo);
      to.setHours(23, 59, 59, 999);
      allOrders = allOrders.filter(o => o.createdAt && new Date(o.createdAt) <= to);
    }
    if (city && city !== 'all') {
      allOrders = allOrders.filter(o => (o.customerCity || '').toLowerCase() === city.toLowerCase());
    }
    if (campaign && campaign !== 'all') {
      allOrders = allOrders.filter(o => (o.utmCampaign || '').toLowerCase() === campaign.toLowerCase());
    }
    // Collect all unique campaigns before product filter (for dropdown population)
    const campaigns = [...new Set(allOrders.map(o => o.utmCampaign).filter(Boolean))].sort() as string[];
    // Cumulative confirmed statuses: once confirmed by agent, always counted as confirmed.
    // Subtractive definition — see isConfirmedCumulative in @shared/order-status-sets.
    const DELIVERED_STATUS = 'delivered';
    const CANCELLED_STATUSES = ['refused', 'Injoignable', 'boite vocale'];
    const platforms = [...new Set(allOrders.map(o => (o as any).trafficPlatform).filter(Boolean))].sort();

    // Fetch all order items for the current order set.
    // We also select orders.rawProductName as a fallback because order_items.raw_product_name
    // is sometimes NULL (e.g. legacy Shopify webhook orders where the name was only stored at
    // the order level). COALESCE(item name, order name) ensures we always get a real string.
    const orderIds = allOrders.map(o => o.id);
    let allItems: any[] = [];
    if (orderIds.length > 0) {
      allItems = await db.select({
        orderId: orderItems.orderId,
        rawProductName: orderItems.rawProductName,
        variantInfo: orderItems.variantInfo,
        orderRawProductName: orders.rawProductName,
        orderStatus: orders.status,
      }).from(orderItems)
        .innerJoin(orders, eq(orderItems.orderId, orders.id))
        .where(inArray(orderItems.orderId, orderIds));
    }

    // Build an order-level name lookup for the orders that have NO items at all
    // (defensive: covers orders created before the order_items table was populated)
    const ordersWithItems = new Set(allItems.map((i: any) => i.orderId));
    const orderNameMap = new Map(allOrders.map(o => [o.id, (o as any).rawProductName as string | null]));
    for (const o of allOrders) {
      if (!ordersWithItems.has(o.id)) {
        allItems.push({
          orderId: o.id,
          rawProductName: null,
          orderRawProductName: orderNameMap.get(o.id) ?? null,
          orderStatus: o.status,
        });
      }
    }

    // Apply product filter — narrow orders to those containing the selected product.
    // Use COALESCE: item-level name first, then order-level name as fallback.
    if (product && product !== 'all' && allItems.length > 0) {
      const matchingOrderIds = new Set(
        allItems
          .filter(i => {
            const name = i.rawProductName || i.orderRawProductName || '';
            return name.toLowerCase() === product.toLowerCase();
          })
          .map(i => i.orderId)
      );
      allOrders = allOrders.filter(o => matchingOrderIds.has(o.id));
    }

    // Compute stats over the fully-filtered order set
    const total = allOrders.length;
    const confirmed = allOrders.filter(o => isConfirmedCumulative(o.status)).length;
    const inProgress = allOrders.filter(o => o.status === 'in_progress').length;
    const delivered = allOrders.filter(o => o.status === DELIVERED_STATUS).length;
    const cancelled = allOrders.filter(o => CANCELLED_STATUSES.includes(o.status) || o.status.startsWith('Annulé')).length;
    const revenue = allOrders.filter(o => o.status === DELIVERED_STATUS).reduce((s, o) => s + o.totalPrice, 0);
    const confirmRate = total > 0 ? Math.round((confirmed / total) * 100) : 0;
    // deliveryRate = delivered / confirmed (not divided by total)
    const deliveryRate = confirmed > 0 ? Math.round((delivered / confirmed) * 100) : 0;

    const dailyMap: Record<string, { total: number; confirmed: number; delivered: number }> = {};
    for (const o of allOrders) {
      if (!o.createdAt) continue;
      const d = new Date(o.createdAt);
      const day = `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}/${d.getFullYear()}`;
      if (!dailyMap[day]) dailyMap[day] = { total: 0, confirmed: 0, delivered: 0 };
      dailyMap[day].total++;
      if (isConfirmedCumulative(o.status)) dailyMap[day].confirmed++;
      if (o.status === DELIVERED_STATUS) dailyMap[day].delivered++;
    }
    const daily = Object.entries(dailyMap)
      .sort(([a], [b]) => {
        const [da, ma, ya] = a.split('/').map(Number);
        const [db2, mb, yb] = b.split('/').map(Number);
        return new Date(ya, ma-1, da).getTime() - new Date(yb, mb-1, db2).getTime();
      })
      .map(([date, d]) => ({ date, ...d }));

    const cityMap: Record<string, { total: number; confirmed: number; delivered: number }> = {};
    for (const o of allOrders) {
      const c = o.customerCity || 'Inconnue';
      if (!cityMap[c]) cityMap[c] = { total: 0, confirmed: 0, delivered: 0 };
      cityMap[c].total++;
      if (isConfirmedCumulative(o.status)) cityMap[c].confirmed++;
      if (o.status === DELIVERED_STATUS) cityMap[c].delivered++;
    }
    const cities = Object.entries(cityMap)
      .map(([name, d]) => ({
        name,
        ...d,
        confirmRate: d.total > 0 ? Math.round((d.confirmed / d.total) * 100) : 0,
        deliveryRate: d.confirmed > 0 ? Math.round((d.delivered / d.confirmed) * 100) : 0,
      }))
      .sort((a, b) => b.total - a.total);

    const filteredOrderIds = new Set(allOrders.map(o => o.id));
    const filteredItems = allItems.filter(i => filteredOrderIds.has(i.orderId));
    const productMap: Record<string, { total: number; confirmed: number; inProgress: number; delivered: number }> = {};
    for (const item of filteredItems) {
      // COALESCE: item-level name → order-level name → fallback label
      const name = item.rawProductName || item.orderRawProductName || 'Produit Sans Nom';
      const v = (item.variantInfo ?? '').trim();
      // Guard: don't append variant if rawProductName already contains it (handles
      // combined "Name - Variant" stored by new webhook/manual-order logic)
      const variantNotInName = v && !name.includes(v);
      const displayKey = (variantNotInName && v !== 'Default Title' && v !== 'null' && v !== '-') ? `${name} - ${v}` : name;
      if (!productMap[displayKey]) productMap[displayKey] = { total: 0, confirmed: 0, inProgress: 0, delivered: 0 };
      productMap[displayKey].total++;
      if (isConfirmedCumulative(item.orderStatus)) productMap[displayKey].confirmed++;
      if (['in_progress', 'expédié', 'Attente De Ramassage', 'transit', 'unreachable', 'En Cours De Retour'].includes(item.orderStatus)) productMap[displayKey].inProgress++;
      if (item.orderStatus === DELIVERED_STATUS) productMap[displayKey].delivered++;
    }
    const products = Object.entries(productMap)
      .map(([name, d]) => ({
        name,
        ...d,
        confirmRate: d.total > 0 ? Math.round((d.confirmed / d.total) * 100) : 0,
        deliveryRate: d.confirmed > 0 ? Math.round((d.delivered / d.confirmed) * 100) : 0,
      }))
      .sort((a, b) => b.total - a.total);

    return { total, confirmed, inProgress, delivered, cancelled, revenue, confirmRate, deliveryRate, platforms, daily, products, cities, campaigns };
  }

  async getMediaBuyersSummary(storeId: number, dateFrom?: string, dateTo?: string): Promise<any[]> {
    const buyers = await db.select().from(users)
      .where(and(eq(users.storeId, storeId), eq(users.role, 'media_buyer')));
    const result = await Promise.all(buyers.map(async (buyer) => {
      const stats = await this.getMediaBuyerStats(storeId, buyer.id, undefined, dateFrom, dateTo);
      const profit = await this.getMediaBuyerProfit(storeId, buyer.id, dateFrom, dateTo);
      const buyerCode = buyer.buyerCode;
      const dateConditions: any[] = [];
      if (dateFrom) dateConditions.push(sql`${orders.createdAt} >= ${dateFrom}::timestamp`);
      if (dateTo) dateConditions.push(sql`${orders.createdAt} <= ${dateTo}::timestamp + interval '1 day' - interval '1 second'`);
      const buyerOrders = await db.select().from(orders)
        .where(and(
          eq(orders.storeId, storeId),
          buyerCode
            ? or(eq(orders.mediaBuyerId, buyer.id), sql`${orders.utmSource} ILIKE ${buyerCode + '*%'}`)
            : eq(orders.mediaBuyerId, buyer.id),
          ...dateConditions,
        ));
      const platformMap: Record<string, { total: number; confirmed: number; delivered: number; revenue: number }> = {};
      for (const o of buyerOrders) {
        const plt = (o as any).trafficPlatform || 'Organique';
        if (!platformMap[plt]) platformMap[plt] = { total: 0, confirmed: 0, delivered: 0, revenue: 0 };
        platformMap[plt].total++;
        if (isConfirmedCumulative(o.status)) platformMap[plt].confirmed++;
        if (o.status === 'delivered') { platformMap[plt].delivered++; platformMap[plt].revenue += o.totalPrice; }
      }
      const platformBreakdown = Object.entries(platformMap).map(([platform, s]) => ({
        platform, ...s,
        confirmRate: s.total > 0 ? Math.round((s.confirmed / s.total) * 100) : 0,
      }));
      return {
        id: buyer.id, username: buyer.username, email: buyer.email, buyerCode: buyer.buyerCode,
        ...stats, platformBreakdown,
        adSpendTotal: profit.adSpend,
        netProfit: profit.netProfit,
        productCost: profit.productCost,
        shippingCost: profit.shippingCost,
        agentCommissions: profit.agentCommissions,
      };
    }));
    return result;
  }

  async getOrdersByMediaBuyer(storeId: number, mediaBuyerId: number): Promise<any[]> {
    const [buyer] = await db.select({ buyerCode: users.buyerCode }).from(users).where(eq(users.id, mediaBuyerId));
    const buyerCode = buyer?.buyerCode;
    return await db.select().from(orders)
      .where(and(
        eq(orders.storeId, storeId),
        buyerCode
          ? or(eq(orders.mediaBuyerId, mediaBuyerId), sql`${orders.utmSource} ILIKE ${buyerCode + '*%'}`)
          : eq(orders.mediaBuyerId, mediaBuyerId)
      ))
      .orderBy(desc(orders.createdAt));
  }

  /**
   * The agent ids a user is allowed to see orders for.
   *
   * - owner / admin / media_buyer → undefined (no agent restriction; the
   *   caller applies its own rules)
   * - a plain agent               → their own id
   * - a team lead                 → themselves plus every agent on the team
   *                                 matching their roleInStore
   *
   * A 'both' lead supervises both teams. A confirmation lead also sees 'both'
   * agents, since those handle confirmation too.
   */
  async getVisibleAgentIds(user: { id: number; role: string; storeId: number | null }): Promise<number | number[] | undefined> {
    if (user.role !== 'agent') return undefined;
    if (!user.storeId) return user.id;

    const [own] = await db.select().from(storeAgentSettings)
      .where(and(eq(storeAgentSettings.agentId, user.id), eq(storeAgentSettings.storeId, user.storeId)))
      .limit(1);

    if (!own || own.isTeamLead !== 1) return user.id;

    const leadScope = own.roleInStore || 'confirmation';
    const teamRows = await db.select().from(storeAgentSettings)
      .where(eq(storeAgentSettings.storeId, user.storeId));

    const ids = new Set<number>([user.id]);
    for (const row of teamRows) {
      const r = row.roleInStore || 'confirmation';
      // 'both' on either side overlaps everything.
      if (leadScope === 'both' || r === 'both' || r === leadScope) ids.add(row.agentId);
    }
    return Array.from(ids);
  }

  /** True when this user is a team lead (an agent supervising their team). */
  async isTeamLead(user: { id: number; role: string; storeId: number | null }): Promise<boolean> {
    if (user.role !== 'agent' || !user.storeId) return false;
    const [row] = await db.select().from(storeAgentSettings)
      .where(and(eq(storeAgentSettings.agentId, user.id), eq(storeAgentSettings.storeId, user.storeId)))
      .limit(1);
    return row?.isTeamLead === 1;
  }

  /**
   * Guard for a team lead acting on orders: every order must belong to the
   * store AND be assigned to someone on their team. Without the second check a
   * lead could pass any order id in the request body and reassign or ship an
   * order they can't even see.
   */
  async assertOrdersInAgentScope(orderIds: number[], storeId: number, allowedAgentIds: number[]): Promise<{ ok: boolean; offending: number[] }> {
    if (!orderIds.length) return { ok: true, offending: [] };
    const rows = await db.select({ id: orders.id, assignedToId: orders.assignedToId, storeId: orders.storeId })
      .from(orders).where(inArray(orders.id, orderIds));
    const allowed = new Set(allowedAgentIds);
    const offending = rows
      // A team lead may take an unassigned/new order and distribute it to a
      // confirmation agent. Assigned orders remain restricted to the lead's
      // own team so they still cannot pull work from another team.
      .filter(r => r.storeId !== storeId || (r.assignedToId != null && !allowed.has(r.assignedToId)))
      .map(r => r.id);
    // An id that doesn't exist at all is also out of scope.
    const found = new Set(rows.map(r => r.id));
    for (const id of orderIds) if (!found.has(id)) offending.push(id);
    return { ok: offending.length === 0, offending };
  }

  /**
   * Last-resort city recovery for orders that arrive without one.
   *
   * Some checkouts collect a single free-text address and never populate a
   * city field, so the Ville column ends up empty and no carrier can resolve a
   * destination. The address is matched against the city names already synced
   * from the carriers.
   *
   * Strict on purpose: a match must be a whole token, and an address naming
   * two different known cities returns null rather than picking one. A wrong
   * city here sends a parcel to the wrong place.
   */
  async guessCityFromAddress(storeId: number, address: string): Promise<string | null> {
    const raw = (address || '').trim();
    if (raw.length < 3) return null;

    // No \p{L} here: the tsconfig target predates the unicode property escape,
    // so strip accents then keep letters, digits and Arabic explicitly.
    const norm = (v: string) => (v || '').toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\u0600-\u06FF]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const haystack = ` ${norm(raw)} `;
    if (haystack.trim().length < 3) return null;

    // carrier_cities stores one row per store+carrier with a JSON array of
    // names, not a row per city.
    const rows = await db.select({ cities: carrierCities.cities })
      .from(carrierCities).where(eq(carrierCities.storeId, storeId));

    const names = new Set<string>();
    for (const r of rows) {
      const list = Array.isArray(r.cities) ? r.cities : [];
      for (const c of list) {
        const name = typeof c === 'string' ? c : (c as any)?.name;
        if (typeof name === 'string' && name.trim().length >= 3) names.add(name.trim());
      }
    }
    if (!names.size) return null;

    const hits = new Set<string>();
    for (const name of Array.from(names)) {
      const n = norm(name);
      if (n.length < 3) continue;
      if (haystack.includes(` ${n} `)) hits.add(name);
    }
    // Zero matches, or two different cities named in one address: return null
    // rather than pick. A wrong city sends the parcel to the wrong place.
    if (hits.size !== 1) return null;
    return Array.from(hits)[0];
  }

  /**
   * Store a batch of Meta campaign-day rows.
   *
   * Overwrite, never add: Meta restates spend for up to 72h and the sync
   * re-reads a trailing window every run, so adding would inflate the numbers
   * a little more each day.
   */
  async upsertMetaAdSpend(storeId: number, rows: Array<{
    date: string; campaignId: string; campaignName: string;
    amount: number; currency: string; impressions: number; clicks: number;
    adAccountId?: string;
  }>, adAccountId = ''): Promise<number> {
    let n = 0;
    for (const r of rows) {
      if (!r.date || !r.campaignId) continue;
      const acct = r.adAccountId || adAccountId || '';
      await db.insert(metaAdSpend).values({
        storeId, adAccountId: acct,
        date: r.date, campaignId: r.campaignId, campaignName: r.campaignName,
        amount: r.amount, currency: r.currency, impressions: r.impressions, clicks: r.clicks,
      }).onConflictDoUpdate({
        // Keyed on the account too: two accounts can spend on the same campaign
        // id on the same day, and without this one would silently erase the other.
        target: [metaAdSpend.storeId, metaAdSpend.adAccountId, metaAdSpend.date, metaAdSpend.campaignId],
        set: {
          campaignName: r.campaignName, amount: r.amount, currency: r.currency,
          impressions: r.impressions, clicks: r.clicks, syncedAt: new Date(),
        },
      });
      n++;
    }
    return n;
  }

  /** Meta spend for a store over a date range, newest first. */
  async getMetaAdSpend(storeId: number, since?: string, until?: string) {
    const conds = [eq(metaAdSpend.storeId, storeId)];
    if (since) conds.push(gte(metaAdSpend.date, since));
    if (until) conds.push(lte(metaAdSpend.date, until));
    return db.select().from(metaAdSpend).where(and(...conds)).orderBy(desc(metaAdSpend.date));
  }

  /**
   * Every campaign that has spend, with its mapped product when there is one.
   *
   * Drives the mapping screen: a campaign that appears here without a product
   * is spend that isn't attributed to anything, so new campaigns surface on
   * their own instead of being silently dropped.
   */
  async getMetaCampaignsWithMapping(storeId: number, since?: string, until?: string): Promise<Array<{
    campaignId: string; campaignName: string; totalAmount: number; currency: string;
    days: number; productId: number | null; productName: string | null;
  }>> {
    const conds = [eq(metaAdSpend.storeId, storeId)];
    if (since) conds.push(gte(metaAdSpend.date, since));
    if (until) conds.push(lte(metaAdSpend.date, until));

    const spend = await db.select().from(metaAdSpend).where(and(...conds));
    const maps  = await db.select().from(adCampaignProductMap)
      .where(and(eq(adCampaignProductMap.storeId, storeId), eq(adCampaignProductMap.source, 'meta')));
    const prods = await db.select({ id: products.id, name: products.name })
      .from(products).where(eq(products.storeId, storeId));

    // Distinct days, not rows: two rows for the same day (from two accounts,
    // or a leftover from before the account id was recorded) must not turn a
    // 20-day campaign into a 40-day one.
    const byCampaign = new Map<string, { campaignId: string; campaignName: string; totalAmount: number; currency: string; days: number; dates: Set<string>; seen: Set<string> }>();
    for (const r of spend) {
      const cur = byCampaign.get(r.campaignId);
      // Skip an exact repeat of a (day, account) pair already counted.
      const rowKey = `${r.date}|${(r as any).adAccountId || ''}`;
      if (cur) {
        if (cur.seen.has(rowKey)) continue;
        cur.seen.add(rowKey);
        cur.totalAmount += r.amount;
        cur.dates.add(r.date);
        cur.days = cur.dates.size;
        if (r.campaignName) cur.campaignName = r.campaignName;
      } else {
        byCampaign.set(r.campaignId, {
          campaignId: r.campaignId, campaignName: r.campaignName || r.campaignId,
          totalAmount: r.amount, currency: r.currency, days: 1,
          dates: new Set([r.date]), seen: new Set([rowKey]),
        });
      }
    }

    const mapById = new Map(maps.filter(m => m.campaignId).map(m => [m.campaignId as string, m]));
    // Fall back to the name for rows saved before campaign_id existed.
    const mapByName = new Map(maps.map(m => [m.campaignName, m]));
    const prodName = new Map(prods.map(p => [p.id, p.name]));

    return Array.from(byCampaign.values())
      .map(c => {
        const m = mapById.get(c.campaignId) || mapByName.get(c.campaignName);
        return {
          ...c,
          productId: m?.productId ?? null,
          productName: m ? (prodName.get(m.productId) ?? null) : null,
        };
      })
      .sort((a, b) => b.totalAmount - a.totalAmount);
  }

  /** Link a campaign to a product, or clear the link when productId is null. */
  async setCampaignProductMapping(storeId: number, campaignId: string, campaignName: string, productId: number | null): Promise<void> {
    const existing = await db.select().from(adCampaignProductMap).where(and(
      eq(adCampaignProductMap.storeId, storeId),
      eq(adCampaignProductMap.source, 'meta'),
      eq(adCampaignProductMap.campaignId, campaignId),
    ));

    if (productId == null) {
      if (existing.length) {
        await db.delete(adCampaignProductMap).where(eq(adCampaignProductMap.id, existing[0].id));
      }
      return;
    }

    if (existing.length) {
      await db.update(adCampaignProductMap)
        .set({ productId, campaignName })
        .where(eq(adCampaignProductMap.id, existing[0].id));
    } else {
      await db.insert(adCampaignProductMap).values({
        storeId, source: 'meta', campaignId, campaignName, productId,
      } as any);
    }
  }

  /**
   * Meta spend for the profit page, in MAD centimes, attributed to products.
   *
   * Two conversions happen here and nowhere else:
   *   - the ad account's currency → MAD, at the rate the merchant set. Rows
   *     stay in their original currency in the database so changing the rate
   *     re-values the whole history.
   *   - campaign → product, through the mapping. Spend on an unmapped campaign
   *     is returned in `unattributed`: it is real money and belongs in the
   *     store total, it just can't be charged to a product yet.
   */
  async getMetaSpendForProfit(storeId: number, dateFrom?: string, dateTo?: string): Promise<{
    total: number;
    byProduct: Record<number, number>;
    unattributed: number;
  }> {
    const conds = [eq(metaAdSpend.storeId, storeId)];
    if (dateFrom) conds.push(gte(metaAdSpend.date, dateFrom.substring(0, 10)));
    if (dateTo)   conds.push(lte(metaAdSpend.date, dateTo.substring(0, 10)));

    const rows = await db.select().from(metaAdSpend).where(and(...conds));
    if (!rows.length) return { total: 0, byProduct: {}, unattributed: 0 };

    const store: any = await this.getStore(storeId);
    const rate = (store?.usdToMadRate ?? 1000) / 100;

    const maps = await db.select().from(adCampaignProductMap)
      .where(and(eq(adCampaignProductMap.storeId, storeId), eq(adCampaignProductMap.source, 'meta')));
    const byId   = new Map(maps.filter(m => m.campaignId).map(m => [m.campaignId as string, m.productId]));
    const byName = new Map(maps.map(m => [m.campaignName, m.productId]));

    let total = 0, unattributed = 0;
    const byProduct: Record<number, number> = {};

    for (const r of rows) {
      const mad = r.currency === 'MAD' ? r.amount : Math.round(r.amount * rate);
      total += mad;
      const pid = byId.get(r.campaignId) ?? byName.get(r.campaignName);
      if (pid) byProduct[pid] = (byProduct[pid] || 0) + mad;
      else unattributed += mad;
    }
    return { total, byProduct, unattributed };
  }

  /**
   * Meta spend shaped like manual Publicités entries, so the page can list
   * both together.
   *
   * Read-only and synthetic: these rows live in meta_ad_spend, not ad_spend.
   * They carry a negative id so the UI can tell them apart and refuse to edit
   * or delete them — the next import would just recreate them.
   *
   * One row per product per day: a merchant reconciling a day's spend wants
   * the day's figure, not a line per campaign.
   */
  async getMetaSpendAsEntries(storeId: number, opts: {
    productId?: number | null; dateFrom?: string; dateTo?: string;
  } = {}): Promise<any[]> {
    const conds = [eq(metaAdSpend.storeId, storeId)];
    if (opts.dateFrom) conds.push(gte(metaAdSpend.date, opts.dateFrom.substring(0, 10)));
    if (opts.dateTo)   conds.push(lte(metaAdSpend.date, opts.dateTo.substring(0, 10)));

    const rows = await db.select().from(metaAdSpend).where(and(...conds));
    if (!rows.length) return [];

    const store: any = await this.getStore(storeId);
    const rate = (store?.usdToMadRate ?? 1000) / 100;

    // The magasin chosen on the Meta connection, inherited by every row.
    let metaMagasinId: number | null = null;
    let metaMagasinName: string | null = null;
    try {
      const ads = await this.getIntegrationsByStore(storeId, 'ads');
      const meta: any = ads.find((i: any) => i.provider === 'meta');
      if (meta) metaMagasinId = JSON.parse(meta.credentials || '{}')?.magasinId ?? null;
      // The table renders magasinName, not the id — sending only the id left
      // the column showing an em dash even once a magasin had been chosen.
      if (metaMagasinId) {
        const m: any = await this.getStore(metaMagasinId);
        metaMagasinName = m?.name ?? null;
      }
    } catch {}

    const maps = await db.select().from(adCampaignProductMap)
      .where(and(eq(adCampaignProductMap.storeId, storeId), eq(adCampaignProductMap.source, 'meta')));
    const byId   = new Map(maps.filter(m => m.campaignId).map(m => [m.campaignId as string, m.productId]));
    const byName = new Map(maps.map(m => [m.campaignName, m.productId]));

    const prods = await db.select({ id: products.id, name: products.name })
      .from(products).where(eq(products.storeId, storeId));
    const prodName = new Map(prods.map(p => [p.id, p.name]));

    // One row per PRODUCT for the whole selected period, not one per day.
    // A product advertised every day produced thirty near-identical lines and
    // the figure a merchant actually wants — what this product cost this month,
    // across all its campaigns — had to be added up by hand.
    const grouped = new Map<string, any>();
    for (const r of rows) {
      const pid = byId.get(r.campaignId) ?? byName.get(r.campaignName) ?? null;
      // 'all' or absent: everything. A specific product: only its own rows.
      if (opts.productId !== undefined && opts.productId !== null && pid !== opts.productId) continue;
      if (opts.productId === null && pid !== null) continue;

      const key = String(pid ?? 'none');
      const mad = r.currency === 'MAD' ? r.amount : Math.round(r.amount * rate);
      const cur = grouped.get(key);
      if (cur) {
        cur.amount += mad;
        cur.campaignIds.add(r.campaignId);
        cur.days.add(r.date);
        if (r.date < cur.firstDate) cur.firstDate = r.date;
        if (r.date > cur.date)      cur.date = r.date;   // most recent day
      } else {
        grouped.set(key, {
          // Negative ids mark synthetic rows the UI must not offer to edit.
          id: -(grouped.size + 1),
          storeId, amount: mad,
          magasinId: metaMagasinId,
          magasinName: metaMagasinName,
          date: r.date, firstDate: r.date,
          // Match the label the Publicités page already offers ("Facebook Ads"),
          // so imported and manual entries land under the same source filter
          // instead of splitting the same platform across two names.
          source: 'Facebook Ads', productId: pid,
          productName: pid ? (prodName.get(pid) ?? null) : null,
          addedByName: 'Import Meta Ads',
          readOnly: true,
          campaignIds: new Set([r.campaignId]),
          days: new Set([r.date]),
        });
      }
    }

    return Array.from(grouped.values())
      .map(g => ({
        ...g,
        campaignCount: g.campaignIds.size,
        dayCount: g.days.size,
        // The period this total covers, so a single date column isn't read as
        // "spent on that day".
        periodLabel: g.firstDate === g.date ? g.date : `${g.firstDate} → ${g.date}`,
        campaignIds: undefined,
        days: undefined,
      }))
      .sort((a, b) => b.amount - a.amount);
  }

  /**
   * Manual Facebook entries falling on days the Meta import also covers.
   *
   * Only Facebook-ish sources, and only days Meta actually returned data for:
   * a hand-entered figure for a day Meta has nothing on is not a duplicate,
   * and neither is spend on another platform.
   */
  async getFacebookManualOverlappingMeta(storeId: number): Promise<Array<{
    id: number; date: string; amount: number; source: string;
    productId: number | null; productName: string | null;
    metaAmountSameDay: number;
  }>> {
    const metaRows = await db.select().from(metaAdSpend).where(eq(metaAdSpend.storeId, storeId));
    if (!metaRows.length) return [];

    const store: any = await this.getStore(storeId);
    const rate = (store?.usdToMadRate ?? 1000) / 100;

    const metaByDay = new Map<string, number>();
    for (const r of metaRows) {
      const mad = r.currency === 'MAD' ? r.amount : Math.round(r.amount * rate);
      metaByDay.set(r.date, (metaByDay.get(r.date) || 0) + mad);
    }

    const manual = await db.select().from(adSpend).where(eq(adSpend.storeId, storeId));
    const prods = await db.select({ id: products.id, name: products.name })
      .from(products).where(eq(products.storeId, storeId));
    const prodName = new Map(prods.map(p => [p.id, p.name]));

    return manual
      .filter((e: any) => {
        const src = String(e.source || '').toLowerCase();
        // Only the platform Meta imports — other sources are never duplicates.
        if (!/facebook|meta|fb/.test(src)) return false;
        const day = String(e.date || '').substring(0, 10);
        return metaByDay.has(day);
      })
      .map((e: any) => ({
        id: e.id,
        date: String(e.date).substring(0, 10),
        amount: Number(e.amount || 0),
        source: e.source || '',
        productId: e.productId ?? null,
        productName: e.productId ? (prodName.get(e.productId) ?? null) : null,
        metaAmountSameDay: metaByDay.get(String(e.date).substring(0, 10)) || 0,
      }))
      .sort((a, b) => (a.date < b.date ? 1 : -1));
  }

  /** Delete manual ad-spend entries by id, scoped to the store. */
  async deleteAdSpendEntries(storeId: number, ids: number[]): Promise<number> {
    if (!ids.length) return 0;
    // Scoped to the store so an id from elsewhere can't be removed.
    const res = await db.delete(adSpend)
      .where(and(eq(adSpend.storeId, storeId), inArray(adSpend.id, ids)))
      .returning({ id: adSpend.id });
    return res.length;
  }

  async deleteUser(id: number): Promise<void> {
    // Twelve tables reference users.id. Only orders.assigned_to_id used to be
    // cleared here, so deleting anyone who had touched an order, logged a
    // follow-up or been given product rights failed on a foreign key and the
    // route — which has no try/catch — answered with a bare 500.
    //
    // History is preserved wherever the column is nullable: a follow-up log or
    // a stock movement keeps its row with the author detached, because losing
    // the audit trail is worse than losing the name. Rows that only exist to
    // configure the agent (their product rights, their store settings, their
    // pending email codes) are deleted with them.
    await db.transaction(async (tx) => {
      // Nullable references — detach, keep the row.
      await tx.update(orders).set({ assignedToId: null }).where(eq(orders.assignedToId, id));
      await tx.update(orders).set({ mediaBuyerId: null }).where(eq(orders.mediaBuyerId, id));
      await tx.update(orders).set({ returnConfirmedBy: null }).where(eq(orders.returnConfirmedBy, id));
      await tx.update(orders).set({ lastActionBy: null }).where(eq(orders.lastActionBy, id));
      await tx.update(adSpendTracking).set({ mediaBuyerId: null }).where(eq(adSpendTracking.mediaBuyerId, id));
      await tx.update(adSpend).set({ userId: null }).where(eq(adSpend.userId, id));
      await tx.update(orderFollowUpLogs).set({ agentId: null }).where(eq(orderFollowUpLogs.agentId, id));
      await tx.update(csvProfitReports).set({ userId: null }).where(eq(csvProfitReports.userId, id));
      await tx.update(stockMovements).set({ userId: null }).where(eq(stockMovements.userId, id));

      // NOT NULL references — these rows describe the agent, so they go too.
      await tx.delete(agentProducts).where(eq(agentProducts.agentId, id));
      await tx.delete(storeAgentSettings).where(eq(storeAgentSettings.agentId, id));
      await tx.delete(emailVerificationCodes).where(eq(emailVerificationCodes.userId, id));

      await tx.delete(users).where(eq(users.id, id));
    });
  }

  async getCustomersByStore(storeId: number): Promise<Customer[]> {
    return await db.select().from(customers)
      .where(eq(customers.storeId, storeId))
      .orderBy(desc(customers.createdAt));
  }

  async getClientsWithStats(storeId: number, options?: { magasinId?: number | null }): Promise<any[]> {
    const conditions: any[] = [eq(orders.storeId, storeId)];
    if (options?.magasinId != null) {
      conditions.push(eq(orders.magasinId, options.magasinId));
    }

    const allOrders = await db
      .select({
        orderId: orders.id,
        customerName: orders.customerName,
        customerPhone: orders.customerPhone,
        customerCity: orders.customerCity,
        totalPrice: orders.totalPrice,
        status: orders.status,
        createdAt: orders.createdAt,
      })
      .from(orders)
      .where(and(...conditions))
      .orderBy(desc(orders.createdAt));

    const orderIds = allOrders.map(o => o.orderId);
    let itemsByOrder: Record<number, { productName: string; quantity: number }[]> = {};

    if (orderIds.length > 0) {
      const items = await db
        .select({
          orderId: orderItems.orderId,
          quantity: orderItems.quantity,
          productName: products.name,
          rawProductName: orderItems.rawProductName,
        })
        .from(orderItems)
        .leftJoin(products, eq(orderItems.productId, products.id))
        .where(inArray(orderItems.orderId, orderIds));

      for (const it of items) {
        if (!itemsByOrder[it.orderId]) itemsByOrder[it.orderId] = [];
        itemsByOrder[it.orderId].push({
          productName: it.productName || (it as any).rawProductName || "Produit inconnu",
          quantity: it.quantity || 1,
        });
      }
    }

    const clientMap: Record<string, any> = {};

    for (const order of allOrders) {
      const key = (order.customerPhone || "").trim() || (order.customerName || "").trim().toLowerCase();
      if (!key) continue;

      if (!clientMap[key]) {
        clientMap[key] = {
          customerName: order.customerName,
          customerPhone: order.customerPhone,
          customerCity: order.customerCity,
          orderCount: 0,
          totalSpent: 0,
          lastOrderDate: order.createdAt,
          firstOrderDate: order.createdAt,
          products: {},
        };
      }

      const c = clientMap[key];
      c.orderCount += 1;
      c.totalSpent += order.totalPrice || 0;

      if (order.createdAt && c.lastOrderDate && new Date(order.createdAt) > new Date(c.lastOrderDate)) {
        c.lastOrderDate = order.createdAt;
      }
      if (order.createdAt && c.firstOrderDate && new Date(order.createdAt) < new Date(c.firstOrderDate)) {
        c.firstOrderDate = order.createdAt;
      }

      const items = itemsByOrder[order.orderId] || [];
      for (const it of items) {
        c.products[it.productName] = (c.products[it.productName] || 0) + it.quantity;
      }
    }

    const result = Object.values(clientMap).map((c: any) => ({
      ...c,
      isRepeat: c.orderCount > 1,
      productsList: Object.entries(c.products).map(([name, qty]) => ({ name, quantity: qty })),
      productsSummary: Object.entries(c.products).map(([name, qty]) => `${name} ×${qty}`).join(", "),
    }));

    result.sort((a: any, b: any) => b.totalSpent - a.totalSpent);
    return result;
  }

  async getLoyalClientsWithDeliveries(storeId: number, options?: { magasinId?: number | null }): Promise<any[]> {
    const conditions: any[] = [eq(orders.storeId, storeId)];
    if (options?.magasinId != null) {
      conditions.push(eq(orders.magasinId, options.magasinId));
    }

    const candidateOrders = await db
      .select({
        orderId: orders.id,
        orderNumber: orders.orderNumber,
        customerName: orders.customerName,
        customerPhone: orders.customerPhone,
        customerCity: orders.customerCity,
        totalPrice: orders.totalPrice,
        status: orders.status,
        createdAt: orders.createdAt,
        updatedAt: orders.updatedAt,
      })
      .from(orders)
      .where(and(...conditions))
      .orderBy(desc(orders.updatedAt));

    // Keep client counts aligned with Dashboard/shared status logic.
    // Carrier/import sources may store "Livré", "Livrée", "livre", etc.,
    // not only the canonical "delivered" token.
    const deliveredOrders = candidateOrders.filter(o => isDeliveredStatus(o.status));
    if (deliveredOrders.length === 0) return [];

    const orderIds = deliveredOrders.map(o => o.orderId);
    const itemsByOrder: Record<number, { productName: string; quantity: number }[]> = {};

    const items = await db
      .select({
        orderId: orderItems.orderId,
        quantity: orderItems.quantity,
        productName: products.name,
        rawProductName: orderItems.rawProductName,
      })
      .from(orderItems)
      .leftJoin(products, eq(orderItems.productId, products.id))
      .where(inArray(orderItems.orderId, orderIds));

    for (const it of items) {
      if (!itemsByOrder[it.orderId]) itemsByOrder[it.orderId] = [];
      itemsByOrder[it.orderId].push({
        productName: it.productName || (it as any).rawProductName || "Produit",
        quantity: it.quantity || 1,
      });
    }

    const clientMap: Record<string, any> = {};

    for (const order of deliveredOrders) {
      const key = (order.customerPhone || "").trim() || (order.customerName || "").trim().toLowerCase();
      if (!key) continue;

      if (!clientMap[key]) {
        clientMap[key] = {
          customerName: order.customerName,
          customerPhone: order.customerPhone,
          customerCity: order.customerCity,
          deliveredCount: 0,
          totalSpent: 0,
          firstDelivery: order.updatedAt || order.createdAt,
          lastDelivery: order.updatedAt || order.createdAt,
          products: {},
          deliveries: [],
        };
      }

      const c = clientMap[key];
      c.deliveredCount += 1;
      c.totalSpent += order.totalPrice || 0;

      const deliveryDate = order.updatedAt || order.createdAt;
      if (deliveryDate) {
        if (c.lastDelivery && new Date(deliveryDate) > new Date(c.lastDelivery)) c.lastDelivery = deliveryDate;
        if (c.firstDelivery && new Date(deliveryDate) < new Date(c.firstDelivery)) c.firstDelivery = deliveryDate;
      }

      const orderItemsList = itemsByOrder[order.orderId] || [];
      for (const it of orderItemsList) {
        c.products[it.productName] = (c.products[it.productName] || 0) + it.quantity;
      }

      c.deliveries.push({
        orderNumber: order.orderNumber,
        date: deliveryDate,
        total: order.totalPrice || 0,
        products: orderItemsList,
      });
    }

    const result = Object.values(clientMap).map((c: any) => {
      c.deliveries.sort((a: any, b: any) => new Date(b.date).getTime() - new Date(a.date).getTime());
      return {
        ...c,
        isLoyal: c.deliveredCount > 1,
        productsList: Object.entries(c.products).map(([name, qty]) => ({ name, quantity: qty })),
        productsSummary: Object.entries(c.products).map(([name, qty]) => `${name} ×${qty}`).join(", "),
      };
    });

    result.sort((a: any, b: any) => {
      if (b.deliveredCount !== a.deliveredCount) return b.deliveredCount - a.deliveredCount;
      return b.totalSpent - a.totalSpent;
    });

    return result;
  }

  async getLoyalClients(storeId: number, options?: { magasinId?: number | null }): Promise<any[]> {
    const conditions: any[] = [eq(orders.storeId, storeId)];
    if (options?.magasinId != null) {
      conditions.push(eq(orders.magasinId, options.magasinId));
    }

    const allOrders = await db
      .select({
        orderId: orders.id,
        orderNumber: orders.orderNumber,
        customerName: orders.customerName,
        customerPhone: orders.customerPhone,
        customerCity: orders.customerCity,
        magasinId: orders.magasinId,
        totalPrice: orders.totalPrice,
        status: orders.status,
        createdAt: orders.createdAt,
        updatedAt: orders.updatedAt,
      })
      .from(orders)
      .where(and(...conditions))
      .orderBy(desc(orders.createdAt));

    if (allOrders.length === 0) return [];

    const orderIds = allOrders.map(o => o.orderId);
    const itemsByOrder: Record<number, { productName: string; sku: string | null; quantity: number }[]> = {};

    const items = await db
      .select({
        orderId: orderItems.orderId,
        quantity: orderItems.quantity,
        productName: products.name,
        sku: products.sku,
        rawProductName: orderItems.rawProductName,
      })
      .from(orderItems)
      .leftJoin(products, eq(orderItems.productId, products.id))
      .where(inArray(orderItems.orderId, orderIds));

    for (const it of items) {
      if (!itemsByOrder[it.orderId]) itemsByOrder[it.orderId] = [];
      itemsByOrder[it.orderId].push({
        productName: it.productName || (it as any).rawProductName || "Produit",
        sku: it.sku || null,
        quantity: it.quantity || 1,
      });
    }

    const isDelivered = (status: string) => isDeliveredStatus(status);

    const clientMap: Record<string, any> = {};

    for (const order of allOrders) {
      const key = (order.customerPhone || "").trim() || (order.customerName || "").trim().toLowerCase();
      if (!key) continue;

      if (!clientMap[key]) {
        clientMap[key] = {
          customerName: order.customerName,
          customerPhone: order.customerPhone,
          customerCity: order.customerCity,
          deliveredCount: 0,
          totalOrders: 0,
          totalSpentDelivered: 0,
          lastDelivery: null,
          firstDelivery: null,
          orders: [],
        };
      }

      const c = clientMap[key];
      c.totalOrders += 1;
      const del = isDelivered(order.status);

      if (del) {
        c.deliveredCount += 1;
        c.totalSpentDelivered += order.totalPrice || 0;
        const d = order.updatedAt || order.createdAt;
        if (d) {
          if (!c.lastDelivery || new Date(d) > new Date(c.lastDelivery)) c.lastDelivery = d;
          if (!c.firstDelivery || new Date(d) < new Date(c.firstDelivery)) c.firstDelivery = d;
        }
      }

      c.orders.push({
        orderNumber: order.orderNumber,
        customerName: order.customerName,
        city: order.customerCity,
        phone: order.customerPhone,
        magasinId: order.magasinId,
        status: order.status,
        isDelivered: del,
        date: order.createdAt,
        deliveryDate: del ? (order.updatedAt || order.createdAt) : null,
        total: order.totalPrice || 0,
        products: itemsByOrder[order.orderId] || [],
      });
    }

    const loyal = Object.values(clientMap)
      .filter((c: any) => c.deliveredCount >= 2)
      .map((c: any) => {
        c.orders.sort((a: any, b: any) => new Date(b.date).getTime() - new Date(a.date).getTime());
        return c;
      });

    loyal.sort((a: any, b: any) => {
      if (b.deliveredCount !== a.deliveredCount) return b.deliveredCount - a.deliveredCount;
      return b.totalSpentDelivered - a.totalSpentDelivered;
    });

    return loyal;
  }

  async getOrCreateCustomer(storeId: number, name: string, phone: string, address?: string | null, city?: string | null): Promise<Customer> {
    const [existing] = await db.select().from(customers)
      .where(and(eq(customers.storeId, storeId), eq(customers.phone, phone)));
    if (existing) return existing;

    const [created] = await db.insert(customers).values({
      storeId, name, phone, address: address || null, city: city || null,
      orderCount: 0, totalSpent: 0,
    }).returning();
    return created;
  }

  async updateCustomerStats(customerId: number, orderTotal: number): Promise<void> {
    await db.update(customers).set({
      orderCount: sql`${customers.orderCount} + 1`,
      totalSpent: sql`${customers.totalSpent} + ${orderTotal}`,
    }).where(eq(customers.id, customerId));
  }

  async syncCustomerOnDelivery(storeId: number, order: { customerName: string; customerPhone: string; customerAddress?: string | null; customerCity?: string | null; totalPrice: number }): Promise<void> {
    if (!order.customerPhone) return;
    const customer = await this.getOrCreateCustomer(
      storeId,
      order.customerName,
      order.customerPhone,
      order.customerAddress,
      order.customerCity
    );
    await this.updateCustomerStats(customer.id, order.totalPrice);
  }

  async migrateCustomersFromDeliveredOrders(storeId: number): Promise<number> {
    await db.delete(customers).where(eq(customers.storeId, storeId));

    // Keep the Customers table in sync with the exact same delivered-status
    // vocabulary used by Dashboard and /api/clients/loyal. Carrier integrations
    // may store "Livré", "Livrée", "livre", etc. instead of only "delivered".
    const storeOrders = await db.select().from(orders)
      .where(eq(orders.storeId, storeId));
    const deliveredOrders = storeOrders.filter(order => isDeliveredStatus(order.status));

    for (const order of deliveredOrders) {
      if (!order.customerPhone) continue;
      const customer = await this.getOrCreateCustomer(
        storeId,
        order.customerName,
        order.customerPhone,
        order.customerAddress,
        order.customerCity
      );
      await this.updateCustomerStats(customer.id, order.totalPrice ?? 0);
    }
    const [result] = await db.select({ count: sql<number>`count(*)` })
      .from(customers).where(eq(customers.storeId, storeId));
    return Number(result?.count ?? 0);
  }

  async getSubscription(storeId: number): Promise<Subscription | undefined> {
    const [sub] = await db.select().from(subscriptions)
      .where(eq(subscriptions.storeId, storeId));
    return sub;
  }

  async createSubscription(data: InsertSubscription): Promise<Subscription> {
    const [created] = await db.insert(subscriptions).values(data).returning();
    return created;
  }

  async updateSubscription(id: number, data: Partial<InsertSubscription>): Promise<Subscription | undefined> {
    const [updated] = await db.update(subscriptions).set(data).where(eq(subscriptions.id, id)).returning();
    return updated;
  }

  async incrementMonthlyOrders(storeId: number): Promise<void> {
    // Kept for callers that still bump the legacy counter. The counter is no
    // longer what gates anything — getBillingUsage() counts real orders inside
    // the merchant's own billing window, so a deleted order or a double-fired
    // webhook can't leave the quota permanently wrong.
    await db.update(subscriptions).set({
      currentMonthOrders: sql`${subscriptions.currentMonthOrders} + 1`,
    }).where(eq(subscriptions.storeId, storeId));
  }

  async resetMonthlyOrders(storeId: number): Promise<void> {
    // Manual reset (super-admin). Note this does NOT move billingCycleStart:
    // the period is derived from planStartDate so the merchant's anniversary
    // day never drifts. Rewriting it on every renewal is what used to push a
    // merchant who started on the 25th onto the 1st.
    await db.update(subscriptions).set({
      currentMonthOrders: 0,
      isBlocked: 0,
    }).where(eq(subscriptions.storeId, storeId));
  }

  /**
   * Everything about a store's subscription usage, computed from the
   * merchant's own billing window rather than the calendar month.
   *
   * The order count is a live COUNT over the window — not the stored
   * currentMonthOrders counter, which drifts.
   */
  async getBillingUsage(storeId: number): Promise<{
    period: BillingPeriod;
    used: number;
    limit: number;
    plan: string;
    isExpired: boolean;
    isOverLimit: boolean;
    remaining: number;
  }> {
    const sub = await this.getSubscription(storeId);
    const now = new Date();

    // Anchor on the real plan start; fall back to the legacy cycle field, then
    // to account creation, so existing merchants keep a sensible day.
    const anchorSource = sub?.planStartDate ?? sub?.billingCycleStart ?? sub?.createdAt ?? now;
    const period = getBillingPeriod(anchorSource, now);

    const plan  = sub?.plan ?? 'trial';
    const limit = plan === 'trial' ? 60 : (sub?.monthlyLimit ?? 0);

    const [row] = await db.select({ count: count() }).from(orders).where(and(
      eq(orders.storeId, storeId),
      gte(orders.createdAt, period.start),
      lt(orders.createdAt, period.end),
    ));
    const used = Number(row?.count ?? 0);

    const isExpired   = !!sub?.planExpiryDate && new Date(sub.planExpiryDate) < now;
    // 'pro' and any plan with limit 0 are unmetered.
    const isOverLimit = plan !== 'pro' && limit > 0 && used >= limit;

    return {
      period, used, limit, plan, isExpired, isOverLimit,
      remaining: limit > 0 ? Math.max(0, limit - used) : -1,
    };
  }

  async checkOrderLimit(storeId: number): Promise<{ allowed: boolean; current: number; limit: number; plan: string; isBlocked: boolean }> {
    const u = await this.getBillingUsage(storeId);
    // Orders are never refused on quota — a refused webhook is a lead lost for
    // good, since Shopify and friends give up after a few retries. The quota is
    // surfaced in the UI instead, via checkPaywall().
    return { allowed: true, current: u.used, limit: u.limit, plan: u.plan, isBlocked: u.isOverLimit || u.isExpired };
  }

  /**
   * Whether the merchant should be shown the "renew your plan" wall.
   *
   * isBlocked here means "block the UI", never "drop the order" — order
   * ingestion must stay open regardless.
   */
  async checkPaywall(storeId: number): Promise<{ isExpired: boolean; isLimitReached: boolean; isBlocked: boolean; reason: 'expired' | 'limit' | null; current: number; limit: number; plan: string }> {
    const u = await this.getBillingUsage(storeId);
    const isBlocked = u.isExpired || u.isOverLimit;
    return {
      isExpired: u.isExpired,
      isLimitReached: u.isOverLimit,
      isBlocked,
      reason: u.isExpired ? 'expired' : u.isOverLimit ? 'limit' : null,
      current: u.used, limit: u.limit, plan: u.plan,
    };
  }

  async getAgentPerformance(
    storeId: number,
    options?: { magasinId?: number | null; date?: string; dateFrom?: string; dateTo?: string },
  ): Promise<{ agentId: number; total: number; confirmed: number; delivered: number; cancelled: number }[]> {
    // Count agent ACTIONS taken on a given day (default: today, store local time
    // assumed UTC for now). We group by `last_action_by` (the human who last
    // touched the order) — NOT `assigned_to_id` — so the column reflects real
    // work done that day, not the historical assignment pool.
    //
    // `magasinId` (optional) lets the Team page narrow stats to a single
    // magasin so an owner can see "today, agent X handled N orders in
    // magasin Y".
    const dateStr = options?.date || casablancaToday();
    const dayStart = moroccoDayStart(options?.dateFrom || dateStr);
    const dayEnd = new Date(moroccoDayEnd(options?.dateTo || options?.dateFrom || dateStr).getTime() + 1);

    const conditions = [
      eq(orders.storeId, storeId),
      sql`${orders.lastActionBy} IS NOT NULL`,
      sql`${orders.lastActionAt} >= ${dayStart}`,
      sql`${orders.lastActionAt} < ${dayEnd}`,
    ];
    if (options?.magasinId != null) {
      conditions.push(eq(orders.magasinId, options.magasinId));
    }

    const result = await db.select({
      agentId: orders.lastActionBy,
      total: count(),
      confirmed: sql<number>`count(*) filter (where ${orders.status} not in (${sql.join(NOT_CONFIRMED_STATUSES_ARRAY.map(s => sql`${s}`), sql`, `)}) and ${orders.status} not like 'Pas de réponse%')`,
      // Livrées uses creation date separately (not the last action date).
      delivered: sql<number>`0`,
      cancelled: sql<number>`count(*) filter (where ${orders.status} in ('Annulé (fake)', 'Annulé par client', 'Annulé (faux numéro)', 'Annulé (double)'))`,
      nouveaux: sql<number>`count(*) filter (where lower(${orders.status}) = 'nouveau')`,
      rappels: sql<number>`count(*) filter (where lower(${orders.status}) like 'rappel%')`,
      injoignables: sql<number>`count(*) filter (where lower(${orders.status}) like 'injoignable%')`,
      boiteVocale: sql<number>`count(*) filter (where lower(${orders.status}) like 'boite vocale%')`,
      pasDeReponse: sql<number>`count(*) filter (where lower(${orders.status}) like 'pas de réponse%' or lower(${orders.status}) like 'pas de reponse%')`,
      avgResponseMinutes: sql<number>`ROUND(AVG(EXTRACT(EPOCH FROM (${orders.updatedAt} - ${orders.createdAt}))/60))::int`,
    }).from(orders)
      .where(and(...conditions))
      .groupBy(orders.lastActionBy);

    // Date de création, same cohort as Dashboard's Date de création filter.
    // Attribute each delivered order to its assigned agent, not whoever
    // happened to make the latest unrelated update.
    const deliveredConditions = [
      eq(orders.storeId, storeId),
      sql`${orders.assignedToId} IS NOT NULL`,
      gte(orders.createdAt, dayStart),
      lt(orders.createdAt, dayEnd),
      eq(orders.status, "delivered"),
    ];
    if (options?.magasinId != null) {
      deliveredConditions.push(eq(orders.magasinId, options.magasinId));
    }
    const deliveredRows = await db.select({
      agentId: orders.assignedToId,
      delivered: count(),
    }).from(orders).where(and(...deliveredConditions)).groupBy(orders.assignedToId);
    const deliveredByAgent = new Map(deliveredRows.map(r => [r.agentId!, Number(r.delivered)]));
    const resultAgents = new Set(result.map(r => r.agentId));
    const combined = [
      ...result,
      ...deliveredRows.filter(r => !resultAgents.has(r.agentId)).map(r => ({
        agentId: r.agentId,
        total: 0,
        confirmed: 0,
        delivered: 0,
        cancelled: 0,
        nouveaux: 0,
        rappels: 0,
        injoignables: 0,
        boiteVocale: 0,
        pasDeReponse: 0,
        avgResponseMinutes: null,
      })),
    ];

    return combined.map(r => ({
      agentId: r.agentId!,
      total: Number(r.total),
      confirmed: Number(r.confirmed),
      delivered: deliveredByAgent.get(r.agentId!) ?? 0,
      cancelled: Number(r.cancelled),
      nouveaux: Number(r.nouveaux),
      rappels: Number(r.rappels),
      injoignables: Number(r.injoignables),
      boiteVocale: Number(r.boiteVocale),
      pasDeReponse: Number(r.pasDeReponse),
      avgResponseMinutes: r.avgResponseMinutes != null ? Number(r.avgResponseMinutes) : null,
    }));
  }

  async getAgentComparisonByProduct(
    storeId: number,
  ): Promise<{ productId: number; productName: string; agentId: number; total: number; confirmed: number }[]> {
    const rows = await db.select({
      productId: products.id,
      productName: products.name,
      agentId: orders.assignedToId,
      total: count(),
      confirmed: sql<number>`count(*) filter (where ${orders.status} not in (${sql.join(NOT_CONFIRMED_STATUSES_ARRAY.map(s => sql`${s}`), sql`, `)}) and ${orders.status} not like 'Pas de réponse%')`,
    })
      .from(orders)
      .innerJoin(orderItems, eq(orderItems.orderId, orders.id))
      .innerJoin(products, eq(products.id, orderItems.productId))
      .where(and(eq(orders.storeId, storeId), sql`${orders.assignedToId} IS NOT NULL`))
      .groupBy(products.id, products.name, orders.assignedToId);

    return rows.map(r => ({
      productId: r.productId,
      productName: r.productName,
      agentId: r.agentId!,
      total: Number(r.total),
      confirmed: Number(r.confirmed),
    }));
  }

  async getAgentPerformanceByAssignment(
    storeId: number,
    options?: { magasinId?: number | null; dateFrom?: string | null; dateTo?: string | null; dateType?: TeamDateType },
  ): Promise<{ agentId: number; total: number; confirmed: number; delivered: number; cancelled: number; nouveaux: number; rappels: number; injoignables: number; boiteVocale: number; pasDeReponse: number; avgResponseMinutes: number | null }[]> {
    // Counts orders assigned to each agent in the selected date window.
    // Different question than getAgentPerformance (which counts today's actions):
    // here the denominator is the agent's full assignment pool in the date range,
    // so the Dashboard's confirmation rate doesn't read 0% just because nobody
    // touched anything today.
    const dateColumn = options?.dateType === "shipping" ? orders.pickupDate
      : options?.dateType === "delivery" ? orders.deliveredAt : orders.createdAt;
    const conditions = [
      eq(orders.storeId, storeId),
      sql`${orders.assignedToId} IS NOT NULL`,
    ];
    if (options?.dateType === "shipping" || options?.dateType === "delivery") {
      conditions.push(sql`${dateColumn} IS NOT NULL`);
    }
    if (options?.magasinId != null) conditions.push(eq(orders.magasinId, options.magasinId));
    if (options?.dateFrom)          conditions.push(gte(dateColumn, moroccoDayStart(options.dateFrom)));
    if (options?.dateTo)            conditions.push(lte(dateColumn, moroccoDayEnd(options.dateTo)));

    // 'confirmed' counts every order that progressed past confirmation, using
    // the subtractive definition: everything except new/uncontacted/cancelled/
    // no-answer statuses (see @shared/order-status-sets).
    // Normalise French labels without requiring the unaccent extension.
    const status = sql`translate(lower(trim(coalesce(${orders.status}, ''))), 'éèêëàâäîïôöùûüç', 'eeeeaaaiioouuuc')`;
    const cancelled = sql`${status} like 'annul%' or ${status} in ('cancelled', 'canceled', 'client n''a pas commande', 'produit non disponible')`;
    const rappels = sql`${status} like 'rappel%'`;
    const injoignables = sql`${status} like 'injoignable%'`;
    const boiteVocale = sql`${status} like 'boite vocale%'`;
    const pasDeReponse = sql`${status} like 'pas de reponse%' or ${status} like 'pas reponse%'`;
    const delivered = sql`${status} in ('delivered', 'livre', 'livree', 'livre au client', 'livree au client')`;
    if (options?.dateType === "delivery") conditions.push(delivered);
    const confirmed = sql`${status} <> '' and ${status} not in ('nouveau', 'en cours') and not (${cancelled} or ${rappels} or ${injoignables} or ${boiteVocale} or ${pasDeReponse})`;
    const nouveaux = sql`${status} = 'nouveau' and nullif(trim(${orders.trackNumber}), '') is null
      and coalesce(${orders.commentStatus}, '') not in (${sql.join(Array.from(SHIPPED_STATUS_SET).map(s => sql`${s}`), sql`, `)})`;
    const rows = await db.select({
      agentId:   orders.assignedToId,
      total:     count(),
      confirmed: sql<number>`count(*) filter (where ${confirmed})`,
      delivered: sql<number>`count(*) filter (where ${delivered})`,
      cancelled: sql<number>`count(*) filter (where ${cancelled})`,
      nouveaux: sql<number>`count(*) filter (where ${nouveaux})`,
      rappels: sql<number>`count(*) filter (where ${rappels})`,
      injoignables: sql<number>`count(*) filter (where ${injoignables})`,
      boiteVocale: sql<number>`count(*) filter (where ${boiteVocale})`,
      pasDeReponse: sql<number>`count(*) filter (where ${pasDeReponse})`,
      // Time to the last recorded human action by the assigned agent; carrier
      // updatedAt changes must not masquerade as an agent response.
      avgResponseMinutes: sql<number>`round(avg(extract(epoch from (${orders.lastActionAt} - ${orders.createdAt}))/60)
        filter (where ${orders.lastActionBy} = ${orders.assignedToId} and ${orders.lastActionAt} >= ${orders.createdAt} and ${status} <> 'nouveau'))::int`,
    })
      .from(orders)
      .where(and(...conditions))
      .groupBy(orders.assignedToId);

    return rows.map(r => ({
      agentId:   r.agentId!,
      total:     Number(r.total),
      confirmed: Number(r.confirmed),
      delivered: Number(r.delivered),
      cancelled: Number(r.cancelled),
      nouveaux: Number(r.nouveaux),
      rappels: Number(r.rappels),
      injoignables: Number(r.injoignables),
      boiteVocale: Number(r.boiteVocale),
      pasDeReponse: Number(r.pasDeReponse),
      avgResponseMinutes: r.avgResponseMinutes == null ? null : Number(r.avgResponseMinutes),
    }));
  }

  async getAllStores(): Promise<any[]> {
    try {
    // Optimized: 5 bulk queries instead of N×4 (safe at 1000+ stores)
    const allStores = await db.select().from(stores).orderBy(desc(stores.createdAt));
    if (allStores.length === 0) return [];

    const storeIds = allStores.map(s => s.id);

    // 1. All owners (role='owner') for these stores
    const allOwners = await db.select({
      storeId: users.storeId, id: users.id, email: users.email,
      phone: users.phone, createdAt: users.createdAt, username: users.username,
    }).from(users).where(and(
      sql`${users.storeId} = ANY(ARRAY[${sql.raw(storeIds.join(','))}]::int[])`,
      eq(users.role, 'owner'),
    ));
    const ownerMap = new Map(allOwners.map(u => [u.storeId!, u]));

    // 2. All subscriptions
    const allSubs = await db.select().from(subscriptions).where(
      sql`${subscriptions.storeId} = ANY(ARRAY[${sql.raw(storeIds.join(','))}]::int[])`,
    );
    const subMap = new Map(allSubs.map(s => [s.storeId, s]));

    // 3. Team counts per store
    const teamCounts = await db.select({
      storeId: users.storeId, cnt: count(),
    }).from(users).where(
      sql`${users.storeId} = ANY(ARRAY[${sql.raw(storeIds.join(','))}]::int[])`,
    ).groupBy(users.storeId);
    const teamCountMap = new Map(teamCounts.map(r => [r.storeId!, Number(r.cnt)]));

    // 4. Order counts per store (all-time)
    const orderCounts = await db.select({
      storeId: orders.storeId, cnt: count(),
    }).from(orders).where(
      sql`${orders.storeId} = ANY(ARRAY[${sql.raw(storeIds.join(','))}]::int[])`,
    ).groupBy(orders.storeId);
    const orderCountMap = new Map(orderCounts.map(r => [r.storeId, Number(r.cnt)]));

    // 4b. Current calendar-month orders per store
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const monthEnd   = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const monthOrderCounts = await db.select({
      storeId: orders.storeId, cnt: count(),
    }).from(orders).where(
      and(
        sql`${orders.storeId} = ANY(ARRAY[${sql.raw(storeIds.join(','))}]::int[])`,
        sql`${orders.createdAt} >= ${monthStart}`,
        sql`${orders.createdAt} < ${monthEnd}`,
      )
    ).groupBy(orders.storeId);
    const monthOrderMap = new Map(monthOrderCounts.map(r => [r.storeId, Number(r.cnt)]));

    // 5a. Core profit components per store (delivered orders): revenue - productCost - shippingCost
    // packagingCost is a store-level setting (stores.packagingCost × deliveredCount), computed below
    const profitRows = await db.select({
      storeId:      orders.storeId,
      revenue:      sql<number>`COALESCE(SUM(${orders.totalPrice}::bigint), 0)`,
      productCost:  sql<number>`COALESCE(SUM(${orders.productCost}::bigint), 0)`,
      shipping:     sql<number>`COALESCE(SUM(${orders.shippingCost}::bigint), 0)`,
      deliveredCount: sql<number>`COALESCE(COUNT(*), 0)`,
    }).from(orders).where(
      and(
        sql`${orders.storeId} = ANY(ARRAY[${sql.raw(storeIds.join(','))}]::int[])`,
        eq(orders.status, 'delivered'),
      )
    ).groupBy(orders.storeId);

    // 5b. Agent compensation per store. Commission agents remain per delivery;
    // fixed agents are charged once per calendar month since their creation.
    const compensationAgents = await db.select().from(users).where(and(
      sql`${users.storeId} = ANY(ARRAY[${sql.raw(storeIds.join(','))}]::int[])`,
      eq(users.role, 'agent'),
    ));
    const compensationSettings = await db.select().from(storeAgentSettings).where(
      sql`${storeAgentSettings.storeId} = ANY(ARRAY[${sql.raw(storeIds.join(','))}]::int[])`,
    );
    const deliveredAssignments = await db.select({
      storeId: orders.storeId,
      assignedToId: orders.assignedToId,
    }).from(orders).where(and(
      sql`${orders.storeId} = ANY(ARRAY[${sql.raw(storeIds.join(','))}]::int[])`,
      eq(orders.status, 'delivered'),
    ));
    const commissionMap = new Map(storeIds.map(candidateStoreId => [
      candidateStoreId,
      calculateAgentCompensation({
        agents: compensationAgents.filter(agent => agent.storeId === candidateStoreId),
        settings: compensationSettings.filter(setting => setting.storeId === candidateStoreId),
        deliveredOrders: deliveredAssignments.filter(order => order.storeId === candidateStoreId),
      }).totalCostCents,
    ]));

    // 5c. Legacy ad spend per store (amount stored in DH → × 100 to get centimes)
    const legacyAdRows = await db.select({
      storeId: adSpendTracking.storeId,
      total: sql<number>`COALESCE(SUM(${adSpendTracking.amount}::bigint * 100), 0)`,
    }).from(adSpendTracking).where(
      sql`${adSpendTracking.storeId} = ANY(ARRAY[${sql.raw(storeIds.join(','))}]::int[])`,
    ).groupBy(adSpendTracking.storeId);
    const legacyAdMap = new Map(legacyAdRows.map(r => [r.storeId, Number(r.total)]));

    // 5d. New ad_spend table per store (amount already in centimes)
    const newAdRows = await db.select({
      storeId: adSpend.storeId,
      total: sql<number>`COALESCE(SUM(${adSpend.amount}), 0)`,
    }).from(adSpend).where(
      sql`${adSpend.storeId} = ANY(ARRAY[${sql.raw(storeIds.join(','))}]::int[])`,
    ).groupBy(adSpend.storeId);
    const newAdMap = new Map(newAdRows.map(r => [r.storeId, Number(r.total)]));

    // Build a quick lookup: storeId → packagingCost (centimes per delivered order)
    const storePackagingMap = new Map(allStores.map(s => [s.id, Number(s.packagingCost ?? 0)]));

    const profitMap = new Map(profitRows.map(r => {
      const deliveredCnt = Number(r.deliveredCount ?? 0);
      const packaging    = deliveredCnt * (storePackagingMap.get(r.storeId!) ?? 0);
      const base         = Number(r.revenue) - Number(r.productCost) - Number(r.shipping) - packaging;
      const agentComm    = commissionMap.get(r.storeId!) ?? 0;
      const legacyAd     = legacyAdMap.get(r.storeId!)  ?? 0;
      const newAd        = newAdMap.get(r.storeId!)      ?? 0;
      return [r.storeId, base - agentComm - legacyAd - newAd];
    }));

    return allStores.map(store => {
      try {
        const owner = ownerMap.get(store.id);
        const sub   = subMap.get(store.id) ?? null;
        return {
          ...store,
          ownerEmail:      owner?.email      ?? null,
          ownerName:       owner?.username   ?? null,
          ownerPhone:      owner?.phone      ?? null,
          ownerCreatedAt:  owner?.createdAt  ?? null,
          ownerIsActive:   owner?.isActive   ?? 1,
          isEmailVerified: owner?.isEmailVerified ?? 0,
          ownerId:         owner?.id         ?? null,
          teamCount:    teamCountMap.get(store.id)  ?? 0,
          totalOrders:  orderCountMap.get(store.id) ?? 0,
          monthlyOrders: monthOrderMap.get(store.id) ?? 0,
          totalNetProfit: profitMap.get(store.id)   ?? 0,
          subscription: sub ? {
            ...sub,
            automationEnabled:  sub.automationEnabled  ?? null,
            mediaBuyersEnabled: sub.mediaBuyersEnabled ?? null,
            importCsvEnabled:   sub.importCsvEnabled   ?? null,
          } : null,
        };
      } catch (mapErr: any) {
        console.error(`[getAllStores] Error mapping store ${store.id}:`, mapErr?.message ?? mapErr);
        return null;
      }
    }).filter(Boolean);
    } catch (err: any) {
      console.error("[getAllStores] Fatal error:", err?.message ?? err);
      throw err;
    }
  }

  async getGlobalStats(): Promise<{ totalStores: number; activeStores: number; totalRevenue: number; mrr: number; totalOrders: number; expiringCount: number }> {
    const [storeCount] = await db.select({ count: count() }).from(stores);
    const allSubs = await db.select().from(subscriptions).where(eq(subscriptions.isActive, 1));
    const mrr = allSubs.reduce((sum, s) => sum + s.pricePerMonth, 0);
    const [orderCount] = await db.select({ count: count() }).from(orders);
    const now = new Date();
    const in5Days = new Date(now.getTime() + 5 * 24 * 60 * 60 * 1000);
    const expiringCount = allSubs.filter(s => {
      if (!s.planExpiryDate) return false;
      const exp = new Date(s.planExpiryDate);
      return exp >= now && exp <= in5Days;
    }).length;
    return {
      totalStores: Number(storeCount.count),
      activeStores: allSubs.length,
      totalRevenue: mrr,
      mrr,
      totalOrders: Number(orderCount?.count ?? 0),
      expiringCount,
    };
  }

  async toggleStoreActive(storeId: number, isActive: number): Promise<void> {
    await db.update(users).set({ isActive }).where(and(eq(users.storeId, storeId), eq(users.isSuperAdmin, 0)));
    const sub = await this.getSubscription(storeId);
    if (sub) {
      await db.update(subscriptions).set({ isActive }).where(eq(subscriptions.storeId, storeId));
    }
  }

  async changePlan(storeId: number, plan: string, monthlyLimit: number, pricePerMonth: number, planStartDate?: Date | null, planExpiryDate?: Date | null): Promise<void> {
    const sub = await this.getSubscription(storeId);
    const updateData: Record<string, any> = { plan, monthlyLimit, pricePerMonth, isBlocked: 0 };
    if (planStartDate !== undefined) updateData.planStartDate = planStartDate;
    if (planExpiryDate !== undefined) updateData.planExpiryDate = planExpiryDate;
    if (sub) {
      await db.update(subscriptions).set(updateData).where(eq(subscriptions.storeId, storeId));
    } else {
      await db.insert(subscriptions).values({ storeId, plan, monthlyLimit, pricePerMonth, isActive: 1, currentMonthOrders: 0, isBlocked: 0, planStartDate: planStartDate ?? null, planExpiryDate: planExpiryDate ?? null });
    }
  }

  async resetMonthlyOrders(storeId: number): Promise<void> {
    await db.update(subscriptions).set({ currentMonthOrders: 0, billingCycleStart: new Date(), isBlocked: 0 }).where(eq(subscriptions.storeId, storeId));
  }

  async getAgentProducts(agentId: number): Promise<AgentProduct[]> {
    return await db.select().from(agentProducts).where(eq(agentProducts.agentId, agentId));
  }

  async setAgentProducts(agentId: number, storeId: number, productIds: number[]): Promise<AgentProduct[]> {
    await db.delete(agentProducts).where(eq(agentProducts.agentId, agentId));
    if (productIds.length === 0) return [];
    const values = productIds.map(pid => ({ agentId, productId: pid, storeId }));
    return await db.insert(agentProducts).values(values).returning();
  }

  async getNextAgent(storeId: number, magasinId: number | null, productId?: number, customerCity?: string): Promise<number | null> {
    // 1. Load all agents of the SaaS account
    const accountAgents = await db.select().from(users)
      .where(and(eq(users.storeId, storeId), eq(users.role, 'agent'), eq(users.isActive, 1)));

    if (accountAgents.length === 0) return null;

    // 2. CRITICAL: filter to only agents linked to THIS magasin (per stores.agentIds).
    //    If the magasin has no agents linked (empty array), fall through to all
    //    account agents — preserves legacy behavior for unconfigured magasins.
    let storeAgents = accountAgents;
    if (magasinId) {
      const [magasinRow] = await db.select().from(stores)
        .where(eq(stores.id, magasinId)).limit(1);
      const linkedAgentIds: number[] = Array.isArray(magasinRow?.agentIds)
        ? (magasinRow!.agentIds as any[]).map(Number)
        : [];
      if (linkedAgentIds.length > 0) {
        storeAgents = accountAgents.filter(a => linkedAgentIds.includes(a.id));
      }
    }
    if (storeAgents.length === 0) return null;

    // 3. Load per-store agent settings for role and lead percentage.
    //
    // The table now has TWO row types per agent:
    //   - magasin_id IS NULL  → account-wide default (role, allowed products/regions,
    //     commission, fallback %).
    //   - magasin_id = <X>    → per-magasin override (currently leadPercentage only).
    //
    // For role/products/regions filters we want the account-wide default. For
    // leadPercentage in the % engine we want the magasin-specific row, falling
    // back to the default when no magasin row exists.
    const allSettings = await db.select().from(storeAgentSettings)
      .where(eq(storeAgentSettings.storeId, storeId));
    const defaultSettings = allSettings.filter(s => s.magasinId == null);
    const settingsMap = new Map(defaultSettings.map(s => [s.agentId, s]));
    // Map (agentId → leadPercentage) preferring the per-magasin row, then the default.
    const pctMap = new Map<number, number>();
    if (magasinId) {
      for (const s of allSettings) {
        if (s.magasinId === magasinId && s.leadPercentage !== null && s.leadPercentage !== undefined) {
          pctMap.set(s.agentId, Number(s.leadPercentage));
        }
      }
    }
    for (const s of defaultSettings) {
      if (!pctMap.has(s.agentId) && s.leadPercentage !== null && s.leadPercentage !== undefined) {
        pctMap.set(s.agentId, Number(s.leadPercentage));
      }
    }

    // Filter agents to only those with a confirmation role (confirmation or both)
    let eligibleAgents = storeAgents.filter(a => {
      const setting = settingsMap.get(a.id);
      if (!setting) return true; // no settings = default to confirmation eligible
      return setting.roleInStore === 'confirmation' || setting.roleInStore === 'both';
    });

    if (eligibleAgents.length === 0) eligibleAgents = storeAgents;

    // Filter by allowed products if configured
    if (productId) {
      const productFilteredAgents = eligibleAgents.filter(a => {
        const setting = settingsMap.get(a.id);
        if (!setting) return true;
        try {
          const allowed: number[] = JSON.parse(setting.allowedProductIds || '[]');
          if (allowed.length === 0) return true; // empty = all products
          return allowed.includes(productId);
        } catch {
          return true;
        }
      });
      if (productFilteredAgents.length > 0) {
        eligibleAgents = productFilteredAgents;
      }
    }

    // Filter by allowed regions if customerCity is provided
    if (customerCity) {
      const regionFilteredAgents = eligibleAgents.filter(a => {
        const setting = settingsMap.get(a.id);
        if (!setting) return true;
        try {
          const allowedRegions: string[] = JSON.parse(setting.allowedRegions || '[]');
          if (allowedRegions.length === 0) return true; // empty = all regions
          // Check if the customerCity matches any of the agent's allowed regions using keyword matching
          const cityLower = customerCity.toLowerCase();
          return allowedRegions.some(region => {
            const regionKeywords = REGION_CITY_MAP[region] || [];
            return regionKeywords.some(kw => cityLower.includes(kw));
          });
        } catch {
          return true;
        }
      });
      if (regionFilteredAgents.length > 0) {
        eligibleAgents = regionFilteredAgents;
      }
    }

    // ── Resolve distribution method ────────────────────────────────────────
    // Prefer the per-MAGASIN setting (stores.distributionMethod for the
    // specific magasin handling this order). Fallback chain:
    //   1. magasin.distributionMethod (when magasinId is supplied)
    //   2. parent store.distributionMethod (no magasin context)
    //   3. owner.distributionMethod (LEGACY — pre-multi-magasin accounts)
    //   4. 'auto'
    let distMethod: string = 'auto';
    if (magasinId) {
      const [magasinRow] = await db
        .select({ distributionMethod: stores.distributionMethod })
        .from(stores)
        .where(eq(stores.id, magasinId))
        .limit(1);
      if (magasinRow?.distributionMethod) distMethod = magasinRow.distributionMethod;
    } else {
      const [storeRow] = await db
        .select({ distributionMethod: stores.distributionMethod, ownerId: stores.ownerId })
        .from(stores)
        .where(eq(stores.id, storeId))
        .limit(1);
      if (storeRow?.distributionMethod && storeRow.distributionMethod !== 'auto') {
        distMethod = storeRow.distributionMethod;
      } else if (storeRow?.ownerId) {
        const [owner] = await db
          .select({ distributionMethod: users.distributionMethod })
          .from(users)
          .where(eq(users.id, storeRow.ownerId))
          .limit(1);
        distMethod = owner?.distributionMethod || storeRow.distributionMethod || 'auto';
      }
    }

    // lastAssignedAgentId still lives on the parent store row (round-robin pointer).
    const [storeRow] = await db.select({ lastAssignedAgentId: stores.lastAssignedAgentId }).from(stores).where(eq(stores.id, storeId)).limit(1);
    const lastAgentId = storeRow?.lastAssignedAgentId || null;
    console.log(`[DIST] store=${storeId} magasin=${magasinId ?? 'none'} method=${distMethod} eligible=[${eligibleAgents.map(a => a.id).join(',')}]`);

    if (distMethod === 'auto' || !distMethod) {
      // PURE ROUND-ROBIN: next agent after lastAssignedAgent
      const agentIds = eligibleAgents.map(a => a.id);

      if (agentIds.length === 0) return null;
      if (agentIds.length === 1) {
        await db.update(stores).set({ lastAssignedAgentId: agentIds[0] }).where(eq(stores.id, storeId));
        return agentIds[0];
      }

      const lastIndex = lastAgentId ? agentIds.indexOf(lastAgentId) : -1;
      const nextIndex = (lastIndex + 1) % agentIds.length;
      const nextAgentId = agentIds[nextIndex];

      console.log(`[ROUND-ROBIN] agents=${agentIds} last=${lastAgentId} next=${nextAgentId}`);
      await db.update(stores).set({ lastAssignedAgentId: nextAgentId }).where(eq(stores.id, storeId));
      return nextAgentId;

    } else if (distMethod === 'pourcentage') {
      // PERCENTAGE-BASED DISTRIBUTION (works for any number of agents)
      // Reference window: count assignments made AFTER the magasin's distribution_epoch
      // (last time percentages / agent linking / dist method was changed). This ensures
      // changing percentages mid-day, adding new agents, or rebalancing does NOT make
      // historical orders distort the math. Falls back to today 00:00 when no epoch.
      let windowStart = new Date();
      windowStart.setHours(0, 0, 0, 0);

      if (magasinId) {
        const [magasinRow] = await db
          .select({ distributionEpoch: stores.distributionEpoch })
          .from(stores)
          .where(eq(stores.id, magasinId))
          .limit(1);
        if (magasinRow?.distributionEpoch) {
          windowStart = new Date(magasinRow.distributionEpoch);
        }
      } else {
        const [storeRow] = await db
          .select({ distributionEpoch: stores.distributionEpoch })
          .from(stores)
          .where(eq(stores.id, storeId))
          .limit(1);
        if (storeRow?.distributionEpoch) {
          windowStart = new Date(storeRow.distributionEpoch);
        }
      }

      console.log(`[DIST-%] window since=${windowStart.toISOString()} magasin=${magasinId ?? 'none'}`);

      const agentCounts = await Promise.all(
        eligibleAgents.map(async (agent) => {
          const conds: any[] = [
            eq(orders.storeId, storeId),
            eq(orders.assignedToId, agent.id),
            gte(orders.createdAt, windowStart),
          ];
          if (magasinId) conds.push(eq(orders.magasinId, magasinId));
          const [row] = await db
            .select({ count: sql<number>`count(*)` })
            .from(orders)
            .where(and(...conds));
          return { agentId: agent.id, count: Number(row?.count || 0) };
        })
      );

      const totalToday = agentCounts.reduce((s, a) => s + a.count, 0);
      const defaultPct = 100 / eligibleAgents.length;

      // Compute target % per agent. Only fall back to defaultPct when there is
      // NO setting row at all (neither a per-magasin override nor an account-
      // wide default). A setting row with leadPercentage=0 means the user
      // explicitly excluded that agent — respect it.
      const eligibleWithPct = eligibleAgents.map(a => {
        const explicit = pctMap.get(a.id);
        const pct = explicit !== undefined ? explicit : defaultPct;
        return { agentId: a.id, targetPct: pct };
      });

      // Normalize: if user-configured percentages don't sum to 100 (within 0.5),
      // scale them so the deficit math is meaningful.
      const sumPct = eligibleWithPct.reduce((s, a) => s + a.targetPct, 0);
      if (sumPct > 0 && Math.abs(sumPct - 100) > 0.5) {
        // Ratios don't sum to 100 — treat them as relative weights so the user
        // can write 70/15/15 or 5/2/2 and get the same effective distribution.
        console.log(`[DIST-%] Normalizing: sum=${sumPct.toFixed(1)} → scaling to 100`);
        eligibleWithPct.forEach(a => { a.targetPct = (a.targetPct / sumPct) * 100; });
      }

      // Pick the agent with the largest deficit (target − projected actual %)
      let selectedAgentId: number | null = null;
      let maxDeficit = -Infinity;

      for (const { agentId, targetPct } of eligibleWithPct) {
        if (targetPct <= 0) continue; // 0% = excluded, skip entirely
        const currentCount = agentCounts.find(a => a.agentId === agentId)?.count || 0;
        const projectedPct = ((currentCount + 1) / (totalToday + 1)) * 100;
        const deficit = targetPct - projectedPct;
        console.log(`[DIST-%] agent=${agentId} target=${targetPct.toFixed(1)}% today=${currentCount} projected=${projectedPct.toFixed(1)}% deficit=${deficit.toFixed(1)}`);

        if (deficit > maxDeficit) {
          maxDeficit = deficit;
          selectedAgentId = agentId;
        }
      }

      // Strict semantic: if every agent was explicitly excluded (0%), return null
      // rather than silently overriding the user's intent. Caller will leave the
      // order unassigned. The [DIST-%] log lines above make this visible.
      if (!selectedAgentId) {
        console.warn(`[DIST-%] All eligible agents have target=0% — order will remain unassigned`);
      }

      if (selectedAgentId) {
        await db.update(stores)
          .set({ lastAssignedAgentId: selectedAgentId })
          .where(eq(stores.id, storeId));
      }

      console.log(`[DIST-%] → Selected: ${selectedAgentId}`);
      return selectedAgentId;

    } else {
      // Fallback: first eligible agent
      return eligibleAgents[0]?.id || null;
    }
  }

  // When magasinId is undefined → returns ALL rows for the store (legacy behavior).
  // When magasinId is null      → returns ONLY the account-wide default rows (magasin_id IS NULL).
  // When magasinId is a number  → returns ONLY rows for that specific magasin.
  async getStoreAgentSettings(storeId: number, magasinId?: number | null): Promise<StoreAgentSetting[]> {
    const conds: any[] = [eq(storeAgentSettings.storeId, storeId)];
    if (magasinId === null) conds.push(isNull(storeAgentSettings.magasinId));
    else if (typeof magasinId === 'number') conds.push(eq(storeAgentSettings.magasinId, magasinId));
    return await db.select().from(storeAgentSettings).where(and(...conds));
  }

  async getAgentStoreSetting(agentId: number, storeId: number, magasinId?: number | null): Promise<StoreAgentSetting | undefined> {
    const conds: any[] = [
      eq(storeAgentSettings.agentId, agentId),
      eq(storeAgentSettings.storeId, storeId),
    ];
    if (magasinId === null || magasinId === undefined) conds.push(isNull(storeAgentSettings.magasinId));
    else conds.push(eq(storeAgentSettings.magasinId, magasinId));
    const [setting] = await db.select().from(storeAgentSettings).where(and(...conds));
    return setting;
  }

  async upsertStoreAgentSetting(agentId: number, storeId: number, magasinId: number | null, data: { roleInStore?: string; isTeamLead?: number; leadPercentage?: number; allowedProductIds?: string; allowedRegions?: string; commissionRate?: number }): Promise<StoreAgentSetting> {
    const existing = await this.getAgentStoreSetting(agentId, storeId, magasinId);
    if (existing) {
      const [updated] = await db.update(storeAgentSettings)
        .set({ ...data })
        .where(eq(storeAgentSettings.id, existing.id))
        .returning();
      return updated;
    }
    const [created] = await db.insert(storeAgentSettings)
      .values({ agentId, storeId, magasinId, ...data })
      .returning();
    return created;
  }

  // Returns all per-magasin rows for a single agent (used by Team page % grid).
  async getAgentMagasinSettings(agentId: number, storeId: number): Promise<StoreAgentSetting[]> {
    return await db.select().from(storeAgentSettings)
      .where(and(
        eq(storeAgentSettings.agentId, agentId),
        eq(storeAgentSettings.storeId, storeId),
      ));
  }

  async getOrderFollowUpLogs(orderId: number): Promise<OrderFollowUpLog[]> {
    return await db.select().from(orderFollowUpLogs)
      .where(eq(orderFollowUpLogs.orderId, orderId))
      .orderBy(desc(orderFollowUpLogs.createdAt));
  }

  async createOrderFollowUpLog(data: InsertOrderFollowUpLog): Promise<OrderFollowUpLog> {
    const [log] = await db.insert(orderFollowUpLogs).values(data).returning();
    return log;
  }

  async addOrderItem(data: { orderId: number; productId?: number | null; rawProductName?: string; sku?: string; variantInfo?: string; quantity: number; price: number }): Promise<OrderItem> {
    const [item] = await db.insert(orderItems).values({
      orderId: data.orderId,
      productId: data.productId ?? null,
      rawProductName: data.rawProductName ?? null,
      sku: data.sku ?? null,
      variantInfo: data.variantInfo ?? null,
      quantity: data.quantity,
      price: data.price,
    } as any).returning();
    return item;
  }

  async updateOrderItem(id: number, data: { quantity?: number; price?: number; rawProductName?: string; sku?: string; variantInfo?: string; productId?: number | null }): Promise<OrderItem | undefined> {
    const [item] = await db.update(orderItems).set(data as any).where(eq(orderItems.id, id)).returning();
    return item;
  }

  async deleteOrderItem(id: number): Promise<void> {
    await db.delete(orderItems).where(eq(orderItems.id, id));
  }

  async getAgentPermissions(agentId: number): Promise<Record<string, boolean>> {
    const [user] = await db.select().from(users).where(eq(users.id, agentId));
    const defaults: Record<string, boolean> = {
      show_store_orders: false,
      show_revenue: false,
      show_profit: false,
      show_charts: false,
      show_top_products: false,
      show_inventory: false,
      show_all_orders: false,
      can_edit_shipping_fee: false,
      can_ship_orders: false,
    };
    if (!user) return defaults;
    const stored = user.dashboardPermissions as Record<string, boolean> | null;
    return stored ? { ...defaults, ...stored } : defaults;
  }

  async updateAgentPermissions(agentId: number, permissions: Record<string, boolean>): Promise<void> {
    await db.update(users).set({ dashboardPermissions: permissions }).where(eq(users.id, agentId));
  }

  async getAgentWallet(agentId: number, storeId: number, opts?: { dateFrom?: string; dateTo?: string; dateRange?: string }): Promise<{
    totalEarned: number; deliveredThisMonth: number; deliveredTotal: number; commissionRate: number;
    paymentType: "fixed" | "commission"; paymentAmount: number; monthsCount: number; periodLabel: string;
  }> {
    const setting = await this.getAgentStoreSetting(agentId, storeId);
    const rate = Number(setting?.commissionRate ?? 0);
    const agentRows = await db.select().from(users).where(and(eq(users.id, agentId), eq(users.storeId, storeId))).limit(1);
    const now = new Date();
    const todayCasablanca = casablancaToday(now);
    const shiftDateOnly = (date: string, days: number): string => {
      const [year, month, day] = date.split('-').map(Number);
      const shifted = new Date(Date.UTC(year, month - 1, day + days));
      return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`;
    };

    let periodStart: Date;
    let periodEnd: Date = new Date();
    let periodLabel = 'Ce mois';
    let compensationDateFrom = `${todayCasablanca.slice(0, 7)}-01`;
    let compensationDateTo = todayCasablanca;

    if (opts?.dateFrom) {
      periodStart = new Date(opts.dateFrom + 'T00:00:00');
      periodEnd   = opts.dateTo ? new Date(opts.dateTo + 'T23:59:59') : new Date();
      compensationDateFrom = opts.dateFrom;
      compensationDateTo = opts.dateTo ?? todayCasablanca;
      periodLabel = opts.dateFrom === opts.dateTo
        ? opts.dateFrom
        : `${opts.dateFrom} → ${opts.dateTo || "aujourd'hui"}`;
    } else if (opts?.dateRange === 'today') {
      periodStart = new Date(); periodStart.setHours(0, 0, 0, 0);
      compensationDateFrom = todayCasablanca;
      compensationDateTo = todayCasablanca;
      periodLabel = "Aujourd'hui";
    } else if (opts?.dateRange === 'yesterday') {
      periodStart = new Date(); periodStart.setDate(periodStart.getDate() - 1); periodStart.setHours(0, 0, 0, 0);
      periodEnd   = new Date(); periodEnd.setDate(periodEnd.getDate() - 1); periodEnd.setHours(23, 59, 59, 999);
      compensationDateFrom = shiftDateOnly(todayCasablanca, -1);
      compensationDateTo = compensationDateFrom;
      periodLabel = 'Hier';
    } else if (opts?.dateRange === '7days') {
      periodStart = new Date(); periodStart.setDate(periodStart.getDate() - 6); periodStart.setHours(0, 0, 0, 0);
      compensationDateFrom = shiftDateOnly(todayCasablanca, -6);
      compensationDateTo = todayCasablanca;
      periodLabel = '7 derniers jours';
    } else if (opts?.dateRange === 'lastmonth') {
      periodStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      periodEnd   = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
      const [year, month] = todayCasablanca.split('-').map(Number);
      const previousMonthEnd = new Date(Date.UTC(year, month - 1, 0));
      compensationDateTo = `${previousMonthEnd.getUTCFullYear()}-${String(previousMonthEnd.getUTCMonth() + 1).padStart(2, '0')}-${String(previousMonthEnd.getUTCDate()).padStart(2, '0')}`;
      compensationDateFrom = `${compensationDateTo.slice(0, 7)}-01`;
      periodLabel = 'Mois dernier';
    } else if (opts?.dateRange === 'all') {
      periodStart = new Date('2020-01-01');
      compensationDateFrom = '2020-01-01';
      compensationDateTo = todayCasablanca;
      periodLabel = 'Tout le temps';
    } else {
      periodStart = new Date(now.getFullYear(), now.getMonth(), 1);
      periodLabel = 'Ce mois';
    }

    const [totalRow] = await db.select({ count: sql<number>`count(*)` })
      .from(orders)
      .where(and(eq(orders.assignedToId, agentId), eq(orders.storeId, storeId), eq(orders.status, 'delivered')));

    const [periodRow] = await db.select({ count: sql<number>`count(*)` })
      .from(orders)
      .where(and(
        eq(orders.assignedToId, agentId),
        eq(orders.storeId, storeId),
        eq(orders.status, 'delivered'),
        gte(orders.createdAt, periodStart),
        lte(orders.createdAt, periodEnd),
      ));

    const deliveredTotal = Number(totalRow?.count ?? 0);
    const deliveredThisMonth = Number(periodRow?.count ?? 0);
    const compensation = calculateAgentCompensation({
      agents: agentRows,
      settings: setting ? [setting] : [],
      deliveredOrders: Array.from({ length: deliveredThisMonth }, () => ({ assignedToId: agentId })),
      dateFrom: compensationDateFrom,
      dateTo: compensationDateTo,
    });
    const line = compensation.lines[0];
    return {
      totalEarned: Number(line?.totalCostCents ?? 0) / 100,
      deliveredThisMonth,
      deliveredTotal,
      commissionRate: line?.commissionRate ?? rate,
      paymentType: line?.paymentType ?? "commission",
      paymentAmount: line?.paymentAmount ?? Number(agentRows[0]?.paymentAmount ?? 0),
      monthsCount: line?.monthsCount ?? 0,
      periodLabel,
    };
  }

  async getCommissionsSummary(storeId: number, opts?: { dateFrom?: string; dateTo?: string; month?: string; agentId?: string }): Promise<{
    agentId: number; agentName: string; paymentType: "fixed" | "commission";
    paymentAmount: number; monthsCount: number; commissionRate: number;
    deliveredTotal: number; totalOwed: number;
  }[]> {
    const agents = await db.select().from(users).where(and(eq(users.storeId, storeId), eq(users.role, 'agent')));
    const result = [];

    // Calculate date range
    const now = new Date();
    let cutoff: Date;
    let endDate: Date = new Date();
    let compensationDateFrom: string;
    let compensationDateTo: string;

    if (opts?.dateFrom) {
      cutoff = new Date(opts.dateFrom + 'T00:00:00');
      endDate = opts?.dateTo ? new Date(opts.dateTo + 'T23:59:59') : new Date();
      compensationDateFrom = opts.dateFrom;
      compensationDateTo = opts.dateTo ?? casablancaToday(now);
    } else if (opts?.month) {
      // Format: "2026-04" → first and last day of month
      const [year, mon] = opts.month.split('-').map(Number);
      cutoff = new Date(year, mon - 1, 1);
      endDate = new Date(year, mon, 0, 23, 59, 59);
      compensationDateFrom = `${opts.month}-01`;
      compensationDateTo = `${year}-${String(mon).padStart(2, '0')}-${String(new Date(Date.UTC(year, mon, 0)).getUTCDate()).padStart(2, '0')}`;
    } else {
      // Default: current month
      cutoff = new Date(now.getFullYear(), now.getMonth(), 1);
      endDate = new Date();
      compensationDateTo = casablancaToday(now);
      compensationDateFrom = `${compensationDateTo.slice(0, 7)}-01`;
    }

    for (const agent of agents) {
      if (opts?.agentId && String(agent.id) !== opts.agentId) continue;

      const setting = await this.getAgentStoreSetting(agent.id, storeId);
      const rate = Number(setting?.commissionRate ?? 0);

      // Count deliveries in date range — using createdAt (order creation date)
      // Must match the agent's own my-stats and wallet endpoints which also
      // filter by createdAt so admin and agent see identical numbers.
      // Uses the SAME DELIVERED_STATUSES set as /api/stats/filtered (LIVRÉES
      // card) — previously this only matched the exact 'delivered' status,
      // undercounting French status variants and disagreeing with the card.
      const allDelivered = await db.select()
        .from(orders)
        .where(and(
          eq(orders.assignedToId, agent.id),
          eq(orders.storeId, storeId),
          inArray(orders.status, DELIVERED_STATUSES as unknown as string[]),
          gte(orders.createdAt, cutoff),
          lte(orders.createdAt, endDate),
        ));

      const deliveredTotal = allDelivered.length;
      const compensation = calculateAgentCompensation({
        agents: [agent],
        settings: setting ? [setting] : [],
        deliveredOrders: allDelivered,
        dateFrom: compensationDateFrom,
        dateTo: compensationDateTo,
      });
      const line = compensation.lines[0];
      result.push({
        agentId: agent.id,
        agentName: agent.username,
        paymentType: line?.paymentType ?? "commission",
        paymentAmount: line?.paymentAmount ?? Number(agent.paymentAmount ?? 0),
        monthsCount: line?.monthsCount ?? 0,
        commissionRate: line?.commissionRate ?? rate,
        deliveredTotal,
        totalOwed: Number(line?.totalCostCents ?? 0) / 100,
      });
    }
    return result;
  }

  async getStoresByOwner(userId: number): Promise<Store[]> {
    const user = await this.getUserById(userId);
    if (!user) return [];
    // Fetch all stores where ownerId = userId (multi-store owners)
    const ownedStores = await db.select().from(stores).where(eq(stores.ownerId, userId));
    const ownedIds = new Set(ownedStores.map(s => s.id));
    // Also always include the user's primary storeId (created at signup, may have had null ownerId)
    const extra = user.storeId && !ownedIds.has(user.storeId)
      ? await db.select().from(stores).where(eq(stores.id, user.storeId))
      : [];
    return [...ownedStores, ...extra];
  }

  async updateStore(id: number, data: Partial<InsertStore>): Promise<Store | undefined> {
    const [updated] = await db.update(stores).set(data).where(eq(stores.id, id)).returning();
    return updated;
  }

  async bumpDistributionEpoch(magasinId: number): Promise<void> {
    await db.update(stores).set({ distributionEpoch: new Date() }).where(eq(stores.id, magasinId));
  }

  async resetDistribution(magasinId: number): Promise<void> {
    // Manual "réinitialiser la distribution" — wipes the percentage count window AND
    // the round-robin pointer, so the next order starts from a clean slate.
    await db.update(stores)
      .set({ distributionEpoch: new Date(), lastAssignedAgentId: null })
      .where(eq(stores.id, magasinId));
  }

  async deleteStore(id: number): Promise<void> {
    await db.delete(agentProducts).where(eq(agentProducts.storeId, id));
    await db.delete(orderItems).where(
      sql`${orderItems.orderId} IN (SELECT id FROM orders WHERE store_id = ${id})`
    );
    await db.delete(orders).where(eq(orders.storeId, id));
    await db.delete(products).where(eq(products.storeId, id));
    await db.delete(customers).where(eq(customers.storeId, id));
    await db.delete(adSpendTracking).where(eq(adSpendTracking.storeId, id));
    await db.delete(integrationLogs).where(eq(integrationLogs.storeId, id));
    await db.delete(storeIntegrations).where(eq(storeIntegrations.storeId, id));
    await db.delete(subscriptions).where(eq(subscriptions.storeId, id));
    await db.delete(users).where(eq(users.storeId, id));
    await db.delete(stores).where(eq(stores.id, id));
  }

  async createAdSpendEntry(data: InsertAdSpendNew & { userId?: number | null }): Promise<AdSpendNewEntry> {
    const [created] = await db.insert(adSpend).values(data as any).returning();
    return created;
  }

  async getAdSpendEntries(storeId: number, opts?: { productId?: number | null; source?: string; dateFrom?: string; dateTo?: string; userId?: number | null; allUsers?: boolean; magasinId?: number | null }): Promise<(AdSpendNewEntry & { productName?: string; userName?: string; magasinName?: string | null })[]> {
    const conditions: any[] = [eq(adSpend.storeId, storeId)];
    if (opts?.source && opts.source !== 'all') conditions.push(eq(adSpend.source, opts.source));
    if (opts?.dateFrom) conditions.push(sql`${adSpend.date} >= ${opts.dateFrom}`);
    if (opts?.dateTo) conditions.push(sql`${adSpend.date} <= ${opts.dateTo}`);
    if (opts?.productId !== undefined) {
      if (opts.productId === null) conditions.push(sql`${adSpend.productId} IS NULL`);
      else conditions.push(eq(adSpend.productId, opts.productId));
    }
    // userId filter: if provided (non-null non-zero), restrict to that user's entries
    if (opts?.userId !== undefined && opts?.userId !== null && !opts?.allUsers) {
      conditions.push(eq(adSpend.userId as any, opts.userId));
    }
    // magasinId filter: numeric → exact match. Legacy NULL rows are excluded
    // when a specific magasin is picked (they show only under "Tous les magasins").
    if (opts?.magasinId !== undefined && opts?.magasinId !== null) {
      conditions.push(eq((adSpend as any).magasinId, opts.magasinId));
    }
    // Self-join stores to surface the magasin name for the table column.
    // Aliased so it doesn't collide with adSpend.storeId (also FK to stores).
    const magasinTable = aliasedTable(stores, 'magasin_join');
    const rows = await db.select({
      id: adSpend.id, storeId: adSpend.storeId, userId: (adSpend as any).userId,
      magasinId: (adSpend as any).magasinId,
      productId: adSpend.productId,
      source: adSpend.source, date: adSpend.date, amount: adSpend.amount,
      productSellingPrice: adSpend.productSellingPrice, createdAt: adSpend.createdAt,
      productName: products.name,
      userName: users.username,
      magasinName: magasinTable.name,
    }).from(adSpend)
      .leftJoin(products, eq(adSpend.productId, products.id))
      .leftJoin(users, eq((adSpend as any).userId, users.id))
      .leftJoin(magasinTable, eq((adSpend as any).magasinId, magasinTable.id))
      .where(and(...conditions))
      .orderBy(desc(adSpend.date));
    return rows as any[];
  }

  async updateAdSpendEntry(id: number, storeId: number, userId: number | undefined, fields: { date?: string; source?: string; amount?: number; productId?: number | null }): Promise<AdSpendNewEntry | undefined> {
    const conditions: any[] = [eq(adSpend.id, id), eq(adSpend.storeId, storeId)];
    if (userId !== undefined) conditions.push(eq((adSpend as any).userId, userId));
    const [updated] = await db.update(adSpend).set(fields as any).where(and(...conditions)).returning();
    return updated;
  }

  async deleteAdSpendNew(id: number, storeId: number, userId?: number): Promise<void> {
    // If userId is provided, only delete if ownership matches (for media buyers)
    if (userId !== undefined) {
      await db.delete(adSpend).where(and(eq(adSpend.id, id), eq(adSpend.storeId, storeId), eq((adSpend as any).userId, userId)));
    } else {
      await db.delete(adSpend).where(and(eq(adSpend.id, id), eq(adSpend.storeId, storeId)));
    }
  }

  async getCampaignMap(storeId: number): Promise<Record<string, number>> {
    const rows = await db.select().from(adCampaignProductMap)
      .where(eq(adCampaignProductMap.storeId, storeId));
    const map: Record<string, number> = {};
    for (const r of rows) map[r.campaignName] = r.productId;
    return map;
  }

  async upsertCampaignMap(storeId: number, campaignName: string, productId: number): Promise<void> {
    const existing = await db.select().from(adCampaignProductMap)
      .where(and(eq(adCampaignProductMap.storeId, storeId), eq(adCampaignProductMap.campaignName, campaignName)));
    if (existing.length > 0) {
      await db.update(adCampaignProductMap)
        .set({ productId })
        .where(and(eq(adCampaignProductMap.storeId, storeId), eq(adCampaignProductMap.campaignName, campaignName)));
    } else {
      await db.insert(adCampaignProductMap).values({ storeId, campaignName, productId });
    }
  }

  async getAdSpendNewTotal(storeId: number, dateFrom?: string, dateTo?: string): Promise<number> {
    const conditions: any[] = [eq(adSpend.storeId, storeId)];
    if (dateFrom) conditions.push(sql`${adSpend.date} >= ${dateFrom}`);
    if (dateTo) conditions.push(sql`${adSpend.date} <= ${dateTo}`);
    const rows = await db.select({ total: sql<number>`COALESCE(SUM(${adSpend.amount}), 0)` })
      .from(adSpend).where(and(...conditions));
    return Number(rows[0]?.total ?? 0);
  }

  async getMediaBuyerAdSpend(storeId: number, mediaBuyerId: number, dateFrom?: string, dateTo?: string): Promise<AdSpendEntry[]> {
    const conditions = [
      eq(adSpendTracking.storeId, storeId),
      eq(adSpendTracking.mediaBuyerId, mediaBuyerId),
    ];
    if (dateFrom) conditions.push(sql`${adSpendTracking.date} >= ${dateFrom}`);
    if (dateTo) conditions.push(sql`${adSpendTracking.date} <= ${dateTo}`);
    return await db.select().from(adSpendTracking)
      .where(and(...conditions))
      .orderBy(desc(adSpendTracking.date));
  }

  async upsertMediaBuyerAdSpend(entry: InsertAdSpend & { mediaBuyerId: number }): Promise<AdSpendEntry> {
    const existing = await db.select().from(adSpendTracking)
      .where(and(
        eq(adSpendTracking.storeId, entry.storeId),
        eq(adSpendTracking.mediaBuyerId, entry.mediaBuyerId),
        eq(adSpendTracking.date, entry.date),
        entry.productId ? eq(adSpendTracking.productId, entry.productId) : sql`${adSpendTracking.productId} IS NULL`,
        entry.source ? eq(adSpendTracking.source, entry.source) : sql`${adSpendTracking.source} IS NULL`
      ));
    if (existing.length > 0) {
      const [updated] = await db.update(adSpendTracking)
        .set({ amount: entry.amount, notes: entry.notes ?? null, source: entry.source ?? null })
        .where(eq(adSpendTracking.id, existing[0].id))
        .returning();
      return updated;
    }
    const [created] = await db.insert(adSpendTracking).values(entry).returning();
    return created;
  }

  async deleteAdSpendEntry(id: number, storeId: number): Promise<void> {
    await db.delete(adSpendTracking)
      .where(and(eq(adSpendTracking.id, id), eq(adSpendTracking.storeId, storeId)));
  }

  async getAdminAdSpendList(storeId: number, dateFrom?: string, dateTo?: string): Promise<any[]> {
    const conditions: any[] = [eq(adSpendTracking.storeId, storeId)];
    if (dateFrom) conditions.push(sql`${adSpendTracking.date} >= ${dateFrom}`);
    if (dateTo) conditions.push(sql`${adSpendTracking.date} <= ${dateTo}`);
    const entries = await db.select().from(adSpendTracking)
      .where(and(...conditions))
      .orderBy(desc(adSpendTracking.date));
    const allUsers = await db.select({ id: users.id, username: users.username }).from(users).where(eq(users.storeId, storeId));
    const userMap = new Map(allUsers.map(u => [u.id, u.username]));
    const allProducts = await db.select({ id: products.id, name: products.name }).from(products).where(eq(products.storeId, storeId));
    const productMap = new Map(allProducts.map(p => [p.id, p.name]));
    return entries.map(e => ({
      ...e,
      buyerName: e.mediaBuyerId ? (userMap.get(e.mediaBuyerId) ?? `User ${e.mediaBuyerId}`) : 'Inconnu',
      productName: e.productId ? (productMap.get(e.productId) ?? `Produit ${e.productId}`) : null,
    }));
  }

  // COGS helper: computes buying cost from order_items × products.cost_price.
  // Falls back to orders.product_cost when no items are linked to a product.
  async computeOrdersCOGS(orderList: { id: number; productCost: number }[]): Promise<Map<number, number>> {
    if (orderList.length === 0) return new Map();
    const orderIds = orderList.map(o => o.id);
    const rows = await db
      .select({
        orderId: orderItems.orderId,
        cogs: sql<number>`COALESCE(SUM(${products.costPrice} * ${orderItems.quantity}), 0)`,
      })
      .from(orderItems)
      .leftJoin(products, eq(orderItems.productId, products.id))
      .where(inArray(orderItems.orderId, orderIds))
      .groupBy(orderItems.orderId);
    const fromItems = new Map(rows.map(r => [r.orderId!, Number(r.cogs)]));
    // For orders with no items linked to a product, fall back to the cached product_cost
    const result = new Map<number, number>();
    for (const o of orderList) {
      const itemCogs = fromItems.get(o.id) ?? 0;
      result.set(o.id, itemCogs > 0 ? itemCogs : (o.productCost ?? 0));
    }
    return result;
  }

  async getAdminProfitSummary(
    storeId: number,
    dateFrom?: string,
    dateTo?: string,
    productId?: number,
    mediaBuyerIdFilter?: number,
    magasinId?: number,
    source?: string,
  ): Promise<{
    revenue: number; productCost: number; shippingCost: number; packagingCost: number;
    agentCommissions: number; adSpend: number; netProfit: number;
    byBuyer: { buyerId: number; buyerName: string; adSpend: number; revenue: number; netProfit: number }[];
    byAgent: {
      agentId: number; agentName: string; paymentType: "fixed" | "commission";
      paymentAmount: number; commissionRate: number; deliveredCount: number;
      monthsCount: number; totalCommission: number;
    }[];
    ordersCount: number;
  }> {
    // --- Delivered orders (COD: only status='delivered' counts) ---
    const orderConds: any[] = [eq(orders.storeId, storeId), eq(orders.status, 'delivered')];
    if (dateFrom) orderConds.push(sql`${orders.createdAt} >= ${dateFrom}::timestamp`);
    // +1 day so dateTo="2026-07-31" includes orders created on July 31 at any time (matches Dashboard)
    if (dateTo) orderConds.push(sql`${orders.createdAt} <= ${dateTo}::timestamp + interval '1 day' - interval '1 second'`);
    if (mediaBuyerIdFilter) orderConds.push(eq(orders.mediaBuyerId, mediaBuyerIdFilter));
    if (magasinId) orderConds.push(eq(orders.magasinId, magasinId));
    let deliveredOrders = await db.select().from(orders).where(and(...orderConds));

    // Source filter (substring, case-insensitive — same logic as Dashboard /api/stats/filtered)
    if (source) {
      const s = source.toLowerCase();
      deliveredOrders = deliveredOrders.filter(o =>
        ((o.utmSource || o.source || '') as string).toLowerCase().includes(s)
      );
    }

    // Product filter: keep only orders that have an item for the given product
    if (productId) {
      const matchingItems = await db
        .select({ orderId: orderItems.orderId })
        .from(orderItems)
        .where(eq(orderItems.productId, productId));
      const matchingOrderIds = new Set(matchingItems.map(i => i.orderId));
      deliveredOrders = deliveredOrders.filter(o => matchingOrderIds.has(o.id));
    }

    // --- COGS: use order_items × products.cost_price (ground truth), fallback to orders.product_cost ---
    const cogsMap = await this.computeOrdersCOGS(deliveredOrders.map(o => ({ id: o.id, productCost: o.productCost })));

    // --- Per-product packaging cost map (DH/commande from settings.profitDefaults.coutEmballage) ---
    const storeProductsList = await db.select({ id: products.id, settings: products.settings }).from(products).where(eq(products.storeId, storeId));
    const emballageByProductId = new Map<number, number>();
    for (const p of storeProductsList) {
      const val = Number((p.settings as any)?.profitDefaults?.coutEmballage ?? 0);
      if (val > 0) emballageByProductId.set(p.id, val);
    }

    // --- Order items map for delivered orders (needed for per-order packaging) ---
    const deliveredOrderIds = deliveredOrders.map(o => o.id);
    const deliveredItems = deliveredOrderIds.length > 0
      ? await db.select({ orderId: orderItems.orderId, productId: orderItems.productId })
          .from(orderItems).where(inArray(orderItems.orderId, deliveredOrderIds))
      : [];
    const itemsByOrderId = new Map<number, { productId: number | null }[]>();
    for (const item of deliveredItems) {
      const arr = itemsByOrderId.get(item.orderId) ?? [];
      arr.push({ productId: item.productId });
      itemsByOrderId.set(item.orderId, arr);
    }

    // --- Revenue & order costs (delivered only) --- strict Number() to prevent concatenation ---
    let revenue = 0, productCost = 0, shippingCost = 0, packagingCostTotal = 0;
    for (const o of deliveredOrders) {
      revenue += Number(o.totalPrice ?? 0);
      productCost += Number(cogsMap.get(o.id) ?? 0);
      shippingCost += Number(o.shippingCost ?? 0);
      // Packaging: per order (not per quantity) — sum coutEmballage(DH) over items, convert to centimes
      const orderEmballageDH = (itemsByOrderId.get(o.id) ?? [])
        .reduce((sum, item) => sum + (emballageByProductId.get(item.productId ?? 0) ?? 0), 0);
      packagingCostTotal += Math.round(orderEmballageDH * 100);
    }

    // --- Agent compensation ---
    // Commission agents remain per delivered order. Fixed agents are charged
    // once for every calendar month touched by the selected period.
    const agentSettingsAll = await db.select().from(storeAgentSettings).where(eq(storeAgentSettings.storeId, storeId));
    const agentUsersAll = await db.select().from(users).where(eq(users.storeId, storeId));
    const agentById = new Map(agentUsersAll.map(agent => [Number(agent.id), agent]));
    const rateByAgentId = new Map(
      agentSettingsAll.map(setting => [Number(setting.agentId), Number(setting.commissionRate ?? 0)]),
    );
    const compensation = calculateAgentCompensation({
      agents: agentUsersAll,
      settings: agentSettingsAll,
      deliveredOrders,
      dateFrom,
      dateTo,
    });
    const agentCommissions = compensation.totalCostCents;

    // --- Ad Spend: filter by productId when a product filter is active (product-specific ad spend isolation) ---
    // Legacy adSpendTracking table
    const legacyConds: any[] = [eq(adSpendTracking.storeId, storeId)];
    if (dateFrom) legacyConds.push(sql`${adSpendTracking.date} >= ${dateFrom.substring(0, 10)}`);
    if (dateTo) legacyConds.push(sql`${adSpendTracking.date} <= ${dateTo.substring(0, 10)}`);
    if (mediaBuyerIdFilter) legacyConds.push(eq(adSpendTracking.mediaBuyerId, mediaBuyerIdFilter));
    // When a product is selected, only include legacy ad spend explicitly tagged for that product
    if (productId) legacyConds.push(eq(adSpendTracking.productId, productId));
    // When a magasin is selected, scope ad spend to that magasin (legacy NULL rows excluded)
    if (magasinId) legacyConds.push(eq((adSpendTracking as any).magasinId, magasinId));
    const legacyAdSpendRaw = await db.select({ amount: adSpendTracking.amount, mediaBuyerId: adSpendTracking.mediaBuyerId, source: adSpendTracking.source }).from(adSpendTracking).where(and(...legacyConds));
    // Source filter: substring match (e.g. "facebook" matches "Facebook Ads") — same as Dashboard
    const legacyAdSpend = source
      ? legacyAdSpendRaw.filter(e => ((e.source as string) || '').toLowerCase().includes(source.toLowerCase()))
      : legacyAdSpendRaw;
    // Legacy adSpendTracking amounts are stored in DH → multiply by 100 to convert to centimes
    const legacyTotal = legacyAdSpend.reduce((s, e) => s + Math.round(Number(e.amount ?? 0) * 100), 0);

    // New adSpend (Publicités) table
    const newAdConds: any[] = [eq(adSpend.storeId, storeId)];
    if (dateFrom) newAdConds.push(sql`${adSpend.date} >= ${dateFrom.substring(0, 10)}`);
    if (dateTo) newAdConds.push(sql`${adSpend.date} <= ${dateTo.substring(0, 10)}`);
    if (mediaBuyerIdFilter) newAdConds.push(eq((adSpend as any).userId, mediaBuyerIdFilter));
    // When a product is selected, only include ad spend entries for that product
    if (productId) newAdConds.push(eq(adSpend.productId, productId));
    // When a magasin is selected, scope ad spend to that magasin (legacy NULL rows excluded)
    if (magasinId) newAdConds.push(eq((adSpend as any).magasinId, magasinId));
    const newAdEntriesRaw = await db.select({ amount: adSpend.amount, mediaBuyerId: (adSpend as any).userId, source: adSpend.source }).from(adSpend).where(and(...newAdConds));
    // Source filter: substring match (e.g. "google" matches "Google Ads")
    const newAdEntries = source
      ? newAdEntriesRaw.filter(e => ((e.source as string) || '').toLowerCase().includes(source.toLowerCase()))
      : newAdEntriesRaw;
    const newAdTotal = newAdEntries.reduce((s, e) => s + Number(e.amount ?? 0), 0);

    // Meta Ads — imported automatically into meta_ad_spend, which neither of
    // the two tables above covers. Without this the Publicités page showed a
    // real figure while Rentabilité insisted Pub was 0.00 DH and ROAS was
    // infinite: two screens disagreeing about the same money.
    let metaTotal = 0;
    if (!source || /^(meta|facebook)/i.test(source)) {
      try {
        const meta = await this.getMetaSpendForProfit(storeId, dateFrom, dateTo);
        // A product filter charges that product only its own campaigns;
        // unattributed spend belongs to no product and must not be pinned to
        // whichever one happens to be selected.
        metaTotal = productId ? (meta.byProduct[productId] || 0) : meta.total;
      } catch (e: any) {
        console.warn(`[PROFIT] Meta spend unavailable: ${e?.message}`);
      }
    }

    const totalAdSpend = legacyTotal + newAdTotal + metaTotal;

    // --- Final net profit (COD formula) ---
    const netProfit = revenue - productCost - shippingCost - packagingCostTotal - agentCommissions - totalAdSpend;

    // --- byBuyer breakdown — 3-tier attribution so admin fallback orders appear ---
    // Build attribution map for delivered orders only
    const ownerForByBuyer = agentUsersAll.find(u => u.role === 'owner') ?? agentUsersAll.find(u => u.role === 'admin') ?? null;
    const byBuyerAttrMap = this.buildAttributionMap(deliveredOrders, agentUsersAll, ownerForByBuyer?.id ?? null);

    const buyerOrderMap = new Map<number, { revenue: number; orderProfit: number; name: string }>();
    for (const o of deliveredOrders) {
      const attributedId = byBuyerAttrMap.get(o.id);
      if (attributedId === undefined) continue;
      const u = agentUsersAll.find(u => u.id === attributedId);
      const existing = buyerOrderMap.get(attributedId) ?? { revenue: 0, orderProfit: 0, name: u?.username ?? `User ${attributedId}` };
      const assignedAgent = o.assignedToId ? agentById.get(Number(o.assignedToId)) : undefined;
      const agentComm = o.assignedToId
        ? variableCommissionCostCents(assignedAgent, rateByAgentId.get(Number(o.assignedToId)) ?? 0)
        : 0;
      const realCogs = Number(cogsMap.get(o.id) ?? 0);
      existing.revenue += Number(o.totalPrice ?? 0);
      const orderPkgDH = (itemsByOrderId.get(o.id) ?? [])
        .reduce((sum, item) => sum + (emballageByProductId.get(item.productId ?? 0) ?? 0), 0);
      existing.orderProfit += Number(o.totalPrice ?? 0) - realCogs - Number(o.shippingCost ?? 0) - Math.round(orderPkgDH * 100) - agentComm;
      buyerOrderMap.set(attributedId, existing);
    }
    const buyerAdSpendMap = new Map<number, number>();
    for (const e of legacyAdSpend as any[]) {
      // Legacy amounts in DH → centimes
      if (e.mediaBuyerId) buyerAdSpendMap.set(e.mediaBuyerId, Number(buyerAdSpendMap.get(e.mediaBuyerId) ?? 0) + Math.round(Number(e.amount ?? 0) * 100));
    }
    for (const e of newAdEntries) {
      // New table amounts already in centimes
      if (e.mediaBuyerId) buyerAdSpendMap.set(e.mediaBuyerId, Number(buyerAdSpendMap.get(e.mediaBuyerId) ?? 0) + Number(e.amount ?? 0));
    }
    const allBuyerIds = new Set(Array.from(buyerOrderMap.keys()).concat(Array.from(buyerAdSpendMap.keys())));
    const byBuyer = Array.from(allBuyerIds).map(bid => {
      const bo = buyerOrderMap.get(bid);
      const bSpend = Number(buyerAdSpendMap.get(bid) ?? 0);
      const bRevenue = Number(bo?.revenue ?? 0);
      const bOrderProfit = Number(bo?.orderProfit ?? 0);
      const u = agentUsersAll.find(u => u.id === bid);
      return { buyerId: bid, buyerName: u?.username ?? bo?.name ?? `User ${bid}`, adSpend: bSpend, revenue: bRevenue, netProfit: bOrderProfit - bSpend };
    });

    const byAgent = compensation.lines.map(line => ({
      agentId: line.agentId,
      agentName: line.agentName,
      paymentType: line.paymentType,
      paymentAmount: line.paymentAmount,
      commissionRate: line.commissionRate,
      deliveredCount: line.deliveredCount,
      monthsCount: line.monthsCount,
      totalCommission: line.totalCostCents / 100,
    }));

    return { revenue, productCost, shippingCost, packagingCost: packagingCostTotal, agentCommissions, adSpend: totalAdSpend, netProfit, byBuyer, byAgent, ordersCount: deliveredOrders.length };
  }

  async getMediaBuyerProfit(storeId: number, mediaBuyerId: number, dateFrom?: string, dateTo?: string, magasinId?: number): Promise<{
    revenue: number; productCost: number; shippingCost: number; packagingCost: number;
    agentCommissions: number; adSpend: number; netProfit: number; roi: number; deliveredCount: number; totalLeads: number;
  }> {
    const store = await db.select().from(stores).where(eq(stores.id, storeId)).limit(1);
    const storePackaging = Number(store[0]?.packagingCost ?? 0);

    // All leads (total orders attributed to this buyer)
    const allLeadConditions: any[] = [eq(orders.storeId, storeId), eq(orders.mediaBuyerId, mediaBuyerId)];
    if (dateFrom) allLeadConditions.push(sql`${orders.createdAt} >= ${dateFrom}::timestamp`);
    if (dateTo) allLeadConditions.push(sql`${orders.createdAt} <= ${dateTo}::timestamp + interval '1 day' - interval '1 second'`);
    if (magasinId) allLeadConditions.push(eq(orders.magasinId, magasinId));
    const allLeads = await db.select({ id: orders.id }).from(orders).where(and(...allLeadConditions));

    // Delivered orders only — strict filter
    const orderConditions: any[] = [eq(orders.storeId, storeId), eq(orders.status, 'delivered'), eq(orders.mediaBuyerId, mediaBuyerId)];
    if (dateFrom) orderConditions.push(sql`${orders.createdAt} >= ${dateFrom}::timestamp`);
    if (dateTo) orderConditions.push(sql`${orders.createdAt} <= ${dateTo}::timestamp + interval '1 day' - interval '1 second'`);
    if (magasinId) orderConditions.push(eq(orders.magasinId, magasinId));
    const buyerOrders = await db.select().from(orders).where(and(...orderConditions));

    // Per-order costs only include commission agents. Fixed salaries are a
    // store-level overhead and are intentionally not duplicated per buyer.
    const agentSettingsAll = await db.select().from(storeAgentSettings).where(eq(storeAgentSettings.storeId, storeId));
    const agentRateMap = new Map(agentSettingsAll.map(s => [s.agentId, Number(s.commissionRate ?? 0)]));
    const agentUsersAll = await db.select().from(users).where(eq(users.storeId, storeId));
    const agentById = new Map(agentUsersAll.map(agent => [Number(agent.id), agent]));

    // COGS via SQL JOIN (order_items × products.cost_price, fallback to orders.product_cost)
    const buyerCogsMap = await this.computeOrdersCOGS(buyerOrders.map(o => ({ id: o.id, productCost: Number(o.productCost ?? 0) })));

    // All financial aggregations use Number() and COALESCE to prevent string concat
    let revenue = 0, productCost = 0, shippingCost = 0, agentCommissions = 0;
    for (const o of buyerOrders) {
      revenue       += Number(o.totalPrice ?? 0);
      productCost   += Number(buyerCogsMap.get(o.id) ?? 0);
      shippingCost  += Number(o.shippingCost ?? 0);
      if (o.assignedToId) {
        agentCommissions += variableCommissionCostCents(
          agentById.get(Number(o.assignedToId)),
          agentRateMap.get(Number(o.assignedToId)) ?? 0,
        );
      }
    }
    const packagingCostTotal = buyerOrders.length * storePackaging;

    // Legacy adSpendTracking (by mediaBuyerId) — amounts stored in DH → multiply by 100
    const adSpendConditions: any[] = [eq(adSpendTracking.storeId, storeId), eq(adSpendTracking.mediaBuyerId, mediaBuyerId)];
    if (dateFrom) adSpendConditions.push(sql`${adSpendTracking.date} >= ${dateFrom.substring(0, 10)}`);
    if (dateTo) adSpendConditions.push(sql`${adSpendTracking.date} <= ${dateTo.substring(0, 10)}`);
    if (magasinId) adSpendConditions.push(eq((adSpendTracking as any).magasinId, magasinId));
    const legacyEntries = await db.select({ amount: adSpendTracking.amount }).from(adSpendTracking).where(and(...adSpendConditions));
    const legacyAdSpend = legacyEntries.reduce((s, e) => s + Math.round(Number(e.amount ?? 0) * 100), 0);

    // New adSpend table (by userId = mediaBuyerId) — amounts already in centimes
    const newAdSpendConditions: any[] = [eq(adSpend.storeId, storeId), eq((adSpend as any).userId, mediaBuyerId)];
    if (dateFrom) newAdSpendConditions.push(sql`${adSpend.date} >= ${dateFrom.substring(0, 10)}`);
    if (dateTo) newAdSpendConditions.push(sql`${adSpend.date} <= ${dateTo.substring(0, 10)}`);
    if (magasinId) newAdSpendConditions.push(eq((adSpend as any).magasinId, magasinId));
    const newEntries = await db.select({ amount: adSpend.amount }).from(adSpend).where(and(...newAdSpendConditions));
    const newAdSpendTotal = newEntries.reduce((s, e) => s + Number(e.amount ?? 0), 0);

    const totalAdSpend = legacyAdSpend + newAdSpendTotal;
    // COD Net Profit Formula: Revenue - Sourcing - Shipping - Packaging - AgentCommissions - AdSpend
    const netProfit = revenue - productCost - shippingCost - packagingCostTotal - agentCommissions - totalAdSpend;
    const roi = totalAdSpend > 0 ? (netProfit / totalAdSpend) * 100 : 0;

    return { revenue, productCost, shippingCost, packagingCost: packagingCostTotal, agentCommissions, adSpend: totalAdSpend, netProfit, roi, deliveredCount: buyerOrders.length, totalLeads: allLeads.length };
  }

  // ─── 3-Tier Attribution Engine ────────────────────────────────────────
  // Priority: mediaBuyerId → UTM buyerCode match → owner/admin fallback
  private buildAttributionMap(
    allOrders: any[],
    allUsers: any[],
    fallbackUserId: number | null,
  ): Map<number, number> {
    // Build buyerCode → userId lookup (media buyers only)
    const codeToUser = new Map<string, number>();
    for (const u of allUsers) {
      if (u.buyerCode) codeToUser.set(u.buyerCode.toLowerCase().trim(), u.id);
    }

    const map = new Map<number, number>();
    for (const o of allOrders) {
      // Tier 1: explicit media_buyer_id
      if (o.mediaBuyerId) { map.set(o.id, o.mediaBuyerId); continue; }

      // Tier 2: UTM source starts with a buyer code (format: "CODE*Platform" or "CODE")
      if (o.utmSource) {
        const utmLower = (o.utmSource as string).toLowerCase().trim();
        let matched = false;
        for (const [code, uid] of codeToUser) {
          if (utmLower === code || utmLower.startsWith(code + '*') || utmLower.startsWith(code + '-')) {
            map.set(o.id, uid);
            matched = true;
            break;
          }
        }
        if (matched) continue;
      }

      // Tier 3: fallback to owner/admin
      if (fallbackUserId !== null) map.set(o.id, fallbackUserId);
    }
    return map;
  }

  // Normalize status: treat 'delivered' (and French variants) all as delivered
  private isDeliveredStatus(status: string): boolean {
    const s = (status ?? '').toLowerCase().trim();
    return s === 'delivered' || s === 'livré' || s === 'livre' || s === 'livrée' || s === 'livree';
  }

  async getTeamProfitSummary(
    storeId: number,
    dateFrom?: string,
    dateTo?: string,
    productId?: number,
    mediaBuyerIdFilter?: number,
    magasinId?: number,
    source?: string,
  ): Promise<{
    rows: {
      userId: number; userName: string; role: string;
      totalLeads: number; deliveredCount: number;
      revenue: number; productCost: number; shippingCost: number; packagingCost: number;
      agentCommissions: number; adSpend: number; totalCosts: number; netProfit: number;
    }[];
  }> {
    const store = await db.select().from(stores).where(eq(stores.id, storeId)).limit(1);
    const storePackaging = Number(store[0]?.packagingCost ?? 0);

    const allUsers = await db.select().from(users).where(and(eq(users.storeId, storeId), sql`${users.role} IN ('owner','admin','media_buyer')`));
    const agentUsers = await db.select().from(users).where(and(eq(users.storeId, storeId), eq(users.role, 'agent')));
    const agentById = new Map(agentUsers.map(agent => [Number(agent.id), agent]));
    const agentSettingsAll = await db.select().from(storeAgentSettings).where(eq(storeAgentSettings.storeId, storeId));

    const orderConditions: any[] = [eq(orders.storeId, storeId)];
    if (dateFrom) orderConditions.push(sql`${orders.createdAt} >= ${dateFrom}::timestamp`);
    // +1 day so dateTo="2026-07-31" includes orders created on July 31 at any time (matches Dashboard)
    if (dateTo) orderConditions.push(sql`${orders.createdAt} <= ${dateTo}::timestamp + interval '1 day' - interval '1 second'`);
    if (mediaBuyerIdFilter) orderConditions.push(eq(orders.mediaBuyerId, mediaBuyerIdFilter));
    if (magasinId) orderConditions.push(eq(orders.magasinId, magasinId));
    let allOrders = await db.select().from(orders).where(and(...orderConditions));

    // Source filter: substring, case-insensitive — same logic as Dashboard /api/stats/filtered
    if (source) {
      const s = source.toLowerCase();
      allOrders = allOrders.filter(o =>
        ((o.utmSource || o.source || '') as string).toLowerCase().includes(s)
      );
    }

    // Product filter: keep only orders that have an item for the selected product
    if (productId) {
      const matchingItems = await db
        .select({ orderId: orderItems.orderId })
        .from(orderItems)
        .where(eq(orderItems.productId, productId));
      const matchingOrderIds = new Set(matchingItems.map(i => i.orderId));
      allOrders = allOrders.filter(o => matchingOrderIds.has(o.id));
    }

    // Real COGS: order_items × products.cost_price (fallback: orders.product_cost)
    const allDelivered = allOrders.filter(o => this.isDeliveredStatus(o.status));
    const teamCogsMap = await this.computeOrdersCOGS(allDelivered.map(o => ({ id: o.id, productCost: Number(o.productCost) })));

    // Ad spend tables — fetch with source column for filtering
    const adDateConds: any[] = [eq(adSpend.storeId, storeId)];
    if (dateFrom) adDateConds.push(sql`${adSpend.date} >= ${dateFrom.substring(0, 10)}`);
    if (dateTo) adDateConds.push(sql`${adSpend.date} <= ${dateTo.substring(0, 10)}`);
    const allNewAdSpendRaw = await db.select({ userId: (adSpend as any).userId, amount: adSpend.amount, source: adSpend.source }).from(adSpend).where(and(...adDateConds));
    const allNewAdSpend = source
      ? allNewAdSpendRaw.filter(e => ((e.source as string) || '').toLowerCase().includes(source.toLowerCase()))
      : allNewAdSpendRaw;

    const legDateConds: any[] = [eq(adSpendTracking.storeId, storeId)];
    if (dateFrom) legDateConds.push(sql`${adSpendTracking.date} >= ${dateFrom.substring(0, 10)}`);
    if (dateTo) legDateConds.push(sql`${adSpendTracking.date} <= ${dateTo.substring(0, 10)}`);
    const allLegacyAdSpendRaw = await db.select().from(adSpendTracking).where(and(...legDateConds));
    const allLegacyAdSpend = source
      ? allLegacyAdSpendRaw.filter(e => ((e.source as string) || '').toLowerCase().includes(source.toLowerCase()))
      : allLegacyAdSpendRaw;

    // Determine fallback user (owner first, then first admin)
    const ownerUser = allUsers.find(u => u.role === 'owner') ?? allUsers.find(u => u.role === 'admin') ?? null;
    const fallbackUserId = ownerUser?.id ?? null;

    // Build 3-tier attribution map: orderId → responsible userId
    const attributionMap = this.buildAttributionMap(allOrders, allUsers, fallbackUserId);

    const rows = allUsers.map(u => {
      const userOrders = allOrders.filter(o => attributionMap.get(o.id) === u.id);
      const deliveredOrders = userOrders.filter(o => this.isDeliveredStatus(o.status));

      let revenue = 0, productCost = 0, shippingCost = 0, agentCommissions = 0;
      for (const o of deliveredOrders) {
        revenue += Number(o.totalPrice ?? 0);
        productCost += Number(teamCogsMap.get(o.id) ?? 0);
        shippingCost += Number(o.shippingCost ?? 0);
        if (o.assignedToId) {
          const agentSetting = agentSettingsAll.find(as => Number(as.agentId) === Number(o.assignedToId));
          agentCommissions += variableCommissionCostCents(
            agentById.get(Number(o.assignedToId)),
            Number(agentSetting?.commissionRate ?? 0),
          );
        }
      }
      const packagingCost = deliveredOrders.length * storePackaging;
      const newAdSpendTotal = allNewAdSpend.filter(e => e.userId === u.id).reduce((s, e) => s + Number(e.amount ?? 0), 0);
      // Legacy adSpend amounts in DH → multiply by 100 to convert to centimes
      const legacyAdSpendTotal = allLegacyAdSpend.filter(e => e.mediaBuyerId === u.id).reduce((s, e) => s + Math.round(Number(e.amount ?? 0) * 100), 0);
      const totalAdSpend = newAdSpendTotal + legacyAdSpendTotal;
      const totalCosts = productCost + shippingCost + packagingCost + agentCommissions + totalAdSpend;
      const netProfit = revenue - totalCosts;
      return { userId: u.id, userName: u.username, role: u.role, totalLeads: userOrders.length, deliveredCount: deliveredOrders.length, revenue, productCost, shippingCost, packagingCost, agentCommissions, adSpend: totalAdSpend, totalCosts, netProfit };
    });

    // Show rows where the user has any activity (orders or ad spend)
    return { rows: rows.filter(r => r.totalLeads > 0 || r.adSpend > 0 || r.deliveredCount > 0) };
  }

  // ── Payments ─────────────────────────────────────────────────────────────

  async createPayment(data: InsertPayment): Promise<Payment> {
    const [p] = await db.insert(payments).values(data).returning();
    return p;
  }

  async getPayments(): Promise<Payment[]> {
    return db.select().from(payments).orderBy(desc(payments.createdAt));
  }

  async getPaymentsByStore(storeId: number): Promise<Payment[]> {
    return db.select().from(payments).where(eq(payments.storeId, storeId)).orderBy(desc(payments.createdAt));
  }

  async approvePayment(id: number): Promise<void> {
    const [payment] = await db.select().from(payments).where(eq(payments.id, id));
    if (!payment) return;

    // Mark payment as approved
    await db.update(payments).set({ status: "approved" }).where(eq(payments.id, id));

    // Determine plan limits
    const planLimitMap: Record<string, number> = { starter: 1500, pro: 5000, elite: 0 };
    const planPriceMap: Record<string, number> = { starter: 20000, pro: 40000, elite: 70000 };
    const monthlyLimit = planLimitMap[payment.plan] ?? 1500;
    const pricePerMonth = planPriceMap[payment.plan] ?? 20000;

    // Extend/set plan expiry by 30 days from today (or from current expiry if not yet expired)
    const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.storeId, payment.storeId));
    const now = new Date();
    let baseDate = now;
    if (sub?.planExpiryDate) {
      const exp = new Date(sub.planExpiryDate);
      if (exp > now) baseDate = exp; // extend from current expiry
    }
    const newExpiry = new Date(baseDate);
    newExpiry.setDate(newExpiry.getDate() + 30);

    if (sub) {
      await db.update(subscriptions).set({
        plan: payment.plan,
        monthlyLimit,
        pricePerMonth,
        isActive: 1,
        isBlocked: 0,
        planStartDate: now.toISOString(),
        planExpiryDate: newExpiry.toISOString(),
      }).where(eq(subscriptions.storeId, payment.storeId));
    } else {
      await db.insert(subscriptions).values({
        storeId: payment.storeId,
        plan: payment.plan,
        monthlyLimit,
        pricePerMonth,
        isActive: 1,
        isBlocked: 0,
        billingCycleStart: now.toISOString(),
        planStartDate: now.toISOString(),
        planExpiryDate: newExpiry.toISOString(),
        currentMonthOrders: 0,
      });
    }
  }

  async rejectPayment(id: number, notes?: string): Promise<void> {
    await db.update(payments).set({ status: "rejected", notes: notes ?? null }).where(eq(payments.id, id));
  }

  // ── AI Conversations ──────────────────────────────────────────────────────
  async getAiConversations(storeId: number) {
    const { aiConversations } = await import("@shared/schema");
    return db.select().from(aiConversations).where(eq(aiConversations.storeId, storeId)).orderBy(desc(aiConversations.lastMessageAt));
  }

  async getAiConversation(id: number) {
    const { aiConversations } = await import("@shared/schema");
    const [row] = await db.select().from(aiConversations).where(eq(aiConversations.id, id));
    return row;
  }

  async getActiveAiConversationByPhone(storeId: number, phone: string) {
    const { aiConversations } = await import("@shared/schema");
    // Try all possible phone formats to avoid mismatch between stored formats
    const stripped = phone.replace(/^\+/, "");   // remove leading +
    const local    = stripped.startsWith("212") ? `0${stripped.slice(3)}` : stripped;  // 0XXXXXXXX
    const e164     = `+${stripped}`;             // +212XXXXXXXX
    const intl     = stripped;                   // 212XXXXXXXX
    const [row] = await db.select().from(aiConversations).where(
      and(
        eq(aiConversations.storeId, storeId),
        currentMetaSender(storeId) ? eq(aiConversations.metaPhoneNumberId, currentMetaSender(storeId)!) : isNull(aiConversations.metaPhoneNumberId),
        // Include "confirmed" so delivery companion keeps responding post-confirm
        or(
          eq(aiConversations.status, "active"),
          eq(aiConversations.status, "confirmed"),
        ),
        or(
          eq(aiConversations.customerPhone, intl),
          eq(aiConversations.customerPhone, e164),
          eq(aiConversations.customerPhone, local),
          eq(aiConversations.customerPhone, `+${local}`),
        )
      )
    ).orderBy(desc(aiConversations.id));
    return row;
  }

  async getActiveAiConversationByJid(jid: string) {
    const { aiConversations } = await import("@shared/schema");
    const [row] = await db.select().from(aiConversations).where(
      and(
        eq(aiConversations.whatsappJid, jid),
        isNull(aiConversations.metaPhoneNumberId),
        or(
          eq(aiConversations.status, "active"),
          eq(aiConversations.status, "confirmed"),
        ),
      )
    ).orderBy(desc(aiConversations.id));
    return row ?? null;
  }

  async updateConversationJid(id: number, jid: string) {
    const { aiConversations } = await import("@shared/schema");
    await db.update(aiConversations).set({ whatsappJid: jid }).where(eq(aiConversations.id, id));
  }

  async createAiConversation(data: import("@shared/schema").InsertAiConversation) {
    const { aiConversations } = await import("@shared/schema");
    const [row] = await db.insert(aiConversations).values({ ...data, metaPhoneNumberId: currentMetaSender(data.storeId) ?? data.metaPhoneNumberId ?? null }).returning();
    return row;
  }

  async updateAiConversationStatus(id: number, status: string) {
    const { aiConversations } = await import("@shared/schema");
    await db.update(aiConversations).set({ status }).where(eq(aiConversations.id, id));
  }

  async updateConversationConfirmedAt(id: number, ts: Date) {
    const { aiConversations } = await import("@shared/schema");
    await db.update(aiConversations).set({ confirmedAt: ts }).where(eq(aiConversations.id, id));
  }

  async updateConversationNeedsAttention(id: number, val: number) {
    const { aiConversations } = await import("@shared/schema");
    await db.update(aiConversations).set({ needsAttention: val }).where(eq(aiConversations.id, id));
  }

  async updateAiConversationLastMessage(id: number, message: string) {
    const { aiConversations } = await import("@shared/schema");
    await db.update(aiConversations).set({ lastMessage: message, lastMessageAt: new Date() }).where(eq(aiConversations.id, id));
  }

  async setConversationManual(id: number, isManual: number) {
    const { aiConversations } = await import("@shared/schema");
    await db.update(aiConversations).set({ isManual, status: isManual ? "manual" : "active" }).where(eq(aiConversations.id, id));
  }

  async updateConversationStep(id: number, step: number, data?: { city?: string; variant?: string }) {
    const { aiConversations } = await import("@shared/schema");
    const update: Record<string, unknown> = { conversationStep: step };
    if (data?.city)    update.collectedCity    = data.city;
    if (data?.variant) update.collectedVariant = data.variant;
    await db.update(aiConversations).set(update).where(eq(aiConversations.id, id));
  }

  // ── Automation ────────────────────────────────────────────────────────────
  async getMarketingCampaigns(storeId: number) {
    const { marketingCampaigns } = await import("@shared/schema");
    return db.select().from(marketingCampaigns).where(eq(marketingCampaigns.storeId, storeId)).orderBy(desc(marketingCampaigns.createdAt));
  }

  async createMarketingCampaign(data: import("@shared/schema").InsertMarketingCampaign) {
    const { marketingCampaigns } = await import("@shared/schema");
    const [row] = await db.insert(marketingCampaigns).values(data).returning();
    return row;
  }

  async updateCampaignSent(id: number, totalSent: number, status: string) {
    const { marketingCampaigns } = await import("@shared/schema");
    await db.update(marketingCampaigns).set({ totalSent, status }).where(eq(marketingCampaigns.id, id));
  }

  async updateCampaignProgress(id: number, totalSent: number, totalFailed: number, status: string) {
    const { marketingCampaigns } = await import("@shared/schema");
    await db.update(marketingCampaigns).set({ totalSent, totalFailed, status }).where(eq(marketingCampaigns.id, id));
  }

  async getAiLogs(storeId: number, orderId?: number, convId?: number) {
    const { aiLogs } = await import("@shared/schema");
    const { isNull } = await import("drizzle-orm");
    let conds;
    if (convId !== undefined) {
      // Lead conversation: filter by convId
      conds = and(eq(aiLogs.storeId, storeId), eq(aiLogs.convId, convId));
    } else if (orderId !== undefined) {
      conds = and(eq(aiLogs.storeId, storeId), eq(aiLogs.orderId, orderId));
    } else {
      conds = eq(aiLogs.storeId, storeId);
    }
    if (currentMetaSender(storeId)) conds = and(conds, eq(aiLogs.metaPhoneNumberId, currentMetaSender(storeId)!));
    return db.select().from(aiLogs).where(conds).orderBy(aiLogs.createdAt);
  }

  async createAiLog(data: import("@shared/schema").InsertAiLog) {
    const { aiLogs } = await import("@shared/schema");
    const [row] = await db.insert(aiLogs).values({ ...data, metaPhoneNumberId: currentMetaSender(data.storeId) ?? data.metaPhoneNumberId ?? null }).returning();
    return row;
  }

  // ── Lead Sales Mode methods ────────────────────────────────────
  async getConnectedStoreIds(): Promise<number[]> {
    const { whatsappSessions } = await import("@shared/schema");
    const rows = await db.select({ storeId: whatsappSessions.storeId })
      .from(whatsappSessions)
      .where(eq(whatsappSessions.status, "connected"));
    return rows.map(r => r.storeId);
  }

  async phoneHasOrdersInStore(storeId: number, phone: string): Promise<boolean> {
    const { inArray } = await import("drizzle-orm");
    const digits = phone.replace(/\D/g, "");
    const variants = [
      digits,
      `+${digits}`,
      digits.startsWith("212") ? `0${digits.slice(3)}` : `212${digits.startsWith("0") ? digits.slice(1) : digits}`,
    ];
    const result = await db.select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.storeId, storeId), inArray(orders.customerPhone, variants)))
      .limit(1);
    return result.length > 0;
  }

  /** Count all orders for a phone in a store (store-wide, handles 0X/212X variants) */
  async getPhoneOrderCount(storeId: number, phone: string): Promise<number> {
    const digits = phone.replace(/\D/g, "");
    const variants = [
      digits,
      `+${digits}`,
      digits.startsWith("212") ? `0${digits.slice(3)}` : `212${digits.startsWith("0") ? digits.slice(1) : digits}`,
    ];
    const [row] = await db.select({ cnt: count() })
      .from(orders)
      .where(and(eq(orders.storeId, storeId), inArray(orders.customerPhone, variants)));
    return row?.cnt ?? 0;
  }

  async updateLeadFields(convId: number, data: { leadStage?: string; leadName?: string; leadCity?: string; leadAddress?: string; leadProductId?: number | null; leadProductName?: string; leadPrice?: number; leadQuantity?: number; createdOrderId?: number }) {
    const { aiConversations } = await import("@shared/schema");
    await db.update(aiConversations).set(data as any).where(eq(aiConversations.id, convId));
  }

  /**
   * Create a minimal order from carrier-side data. Used when a webhook arrives
   * for a tracking number we don't have in the DB yet (orders shipped before
   * the integration was wired up), or by the "Importer commandes historiques"
   * batch import. Goes through getNextAgent so multi-magasin distribution
   * percentages still apply.
   */
  async createOrderFromCarrier(params: {
    storeId: number;
    magasinId?: number | null;
    provider: string;
    trackingNumber: string;
    customerName: string;
    customerPhone: string;
    customerAddress?: string;
    customerCity?: string;
    totalPrice?: number;
    shippingCost?: number;
    status?: string;
    rawStatus?: string;
    productName?: string;
  }): Promise<import("@shared/schema").Order> {
    // Idempotency guard — if an order with this tracking already exists for the
    // store, return it instead of creating a duplicate. Defends against
    // double-clicked imports and webhooks that race with the import button.
    if (params.trackingNumber) {
      const existing = await this.getOrderByTrackingNumber(params.storeId, params.trackingNumber);
      if (existing) {
        console.log(`[createOrderFromCarrier] Order already exists for tracking="${params.trackingNumber}" (id=${existing.id}) — returning existing.`);
        return existing;
      }
    }

    const productName = params.productName?.trim() || null;
    const orderNumber = `EXT-${params.trackingNumber}`;
    let assignedToId: number | null = null;
    try {
      assignedToId = await this.getNextAgent(
        params.storeId,
        params.magasinId ?? null,
        undefined,
        params.customerCity,
      );
    } catch (e: any) {
      console.warn(`[createOrderFromCarrier] getNextAgent failed: ${e?.message}`);
    }

    const [created] = await db.insert(orders).values({
      storeId:          params.storeId,
      magasinId:        params.magasinId ?? null,
      orderNumber,
      customerName:     params.customerName  || 'Client (importé)',
      customerPhone:    params.customerPhone || '',
      customerAddress:  params.customerAddress || '',
      customerCity:     params.customerCity    || '',
      totalPrice:       params.totalPrice ?? 0,
      shippingCost:     params.shippingCost ?? 0,
      trackNumber:      params.trackingNumber,
      shippingProvider: params.provider,
      status:           params.status || 'Attente De Ramassage',
      // Brand-new order created directly from a carrier record — it is
      // shipped by definition, so stamp pickupDate at creation time (no
      // prior value to preserve, unlike updateOrder/updateOrderStatus).
      pickupDate:       SHIPPED_STATUS_SET.has(params.status || 'Attente De Ramassage') ? new Date() : null,
      commentStatus:    params.rawStatus || '',
      source:           `${params.provider}_webhook`,
      rawProductName:   productName,
      assignedToId:     assignedToId ?? undefined,
    } as any).returning();

    // If the carrier payload carried a product name, persist one order_items row
    // so the parcel shows the product in both the Confirmés and Suivi views.
    if (productName) {
      await db.insert(orderItems).values({
        orderId:        created.id,
        productId:      null,
        rawProductName: productName,
        quantity:       1,
        price:          0,
      });
    }

    return created;
  }

  async createOrderFromLead(data: { storeId: number; customerName: string; customerPhone: string; customerCity: string; customerAddress: string; productId: number | null; productName: string; price: number; quantity?: number }): Promise<import("@shared/schema").Order> {
    const { orderItems: orderItemsTable } = await import("@shared/schema");
    const qty = Math.max(1, data.quantity ?? 1);
    const orderNumber = `LEAD-${Date.now()}`;
    const [order] = await db.insert(orders).values({
      storeId: data.storeId,
      orderNumber,
      customerName: data.customerName,
      customerPhone: data.customerPhone,
      customerCity: data.customerCity,
      customerAddress: data.customerAddress,
      totalPrice: data.price * qty,
      status: "confirme",
      source: "whatsapp",
      utmSource: "WA-Direct-Ad",
      rawProductName: data.productName,
      productCost: 0,
      shippingCost: 0,
      adSpend: 0,
    }).returning();
    // Decrement stock if product linked
    if (data.productId) {
      await db.insert(orderItemsTable).values({
        orderId: order.id,
        productId: data.productId,
        quantity: qty,
        price: data.price,
        rawProductName: data.productName,
      });
      // Decrement stock by quantity
      await db.update(products).set({ stock: sql`${products.stock} - ${qty}` }).where(and(eq(products.id, data.productId), sql`${products.stock} > 0`));
    }
    // Increment monthly order counter
    try { await this.incrementMonthlyOrders(data.storeId); } catch {}
    return order;
  }

  async getWhatsappSession(storeId: number) {
    const { whatsappSessions } = await import("@shared/schema");
    const [row] = await db.select().from(whatsappSessions).where(eq(whatsappSessions.storeId, storeId));
    return row;
  }

  async upsertWhatsappSession(storeId: number, data: { status?: string; phone?: string | null; qrCode?: string | null }) {
    const { whatsappSessions } = await import("@shared/schema");
    const existing = await this.getWhatsappSession(storeId);
    if (existing) {
      const [row] = await db.update(whatsappSessions).set({ ...data, updatedAt: new Date() }).where(eq(whatsappSessions.storeId, storeId)).returning();
      return row;
    }
    const [row] = await db.insert(whatsappSessions).values({ storeId, ...data }).returning();
    return row;
  }

  async getAiSettings(storeId: number) {
    const { aiSettings } = await import("@shared/schema");
    const [row] = await db.select().from(aiSettings).where(eq(aiSettings.storeId, storeId));
    return row;
  }

  async upsertAiSettings(storeId: number, data: { scopeMode?: string; enabled?: number; systemPrompt?: string | null; enabledProductIds?: number[]; openaiApiKey?: string | null; openrouterApiKey?: string | null; aiModel?: string | null; greenApiInstanceId?: string | null; greenApiApiToken?: string | null }) {
    const { aiSettings } = await import("@shared/schema");
    if (!Number.isSafeInteger(storeId) || storeId <= 0) throw new Error("Magasin introuvable.");
    return db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`ai-settings:${storeId}`}))`);
      const [existing] = await tx.select().from(aiSettings).where(eq(aiSettings.storeId, storeId));
      const instanceId = (data.greenApiInstanceId !== undefined ? data.greenApiInstanceId : existing?.greenApiInstanceId)?.trim();
      if (instanceId) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`green-instance:${instanceId}`}))`);
        const linked = await tx.select({ storeId: aiSettings.storeId }).from(aiSettings)
          .where(sql`trim(${aiSettings.greenApiInstanceId}) = ${instanceId}`).limit(2);
        if (linked.some(row => row.storeId !== storeId)) {
          throw Object.assign(new Error("Cette instance Green API est déjà liée à un autre compte. Utilisez votre propre instance."), { statusCode: 409 });
        }
      }
      if (existing) {
        const [row] = await tx.update(aiSettings).set({ ...data, updatedAt: new Date() }).where(eq(aiSettings.storeId, storeId)).returning();
        return row;
      }
      const [row] = await tx.insert(aiSettings).values({ storeId, ...data }).returning();
      return row;
    });
  }

  // ── Recovery Settings ──────────────────────────────────────────────────────
  async getRecoverySettings(storeId: number) {
    const { recoverySettings } = await import("@shared/schema");
    const [row] = await db.select().from(recoverySettings).where(eq(recoverySettings.storeId, storeId));
    return row;
  }

  async upsertRecoverySettings(storeId: number, data: { enabled?: number; waitMinutes?: number }) {
    const { recoverySettings } = await import("@shared/schema");
    const existing = await this.getRecoverySettings(storeId);
    if (existing) {
      const [row] = await db.update(recoverySettings).set({ ...data, updatedAt: new Date() }).where(eq(recoverySettings.storeId, storeId)).returning();
      return row;
    }
    const [row] = await db.insert(recoverySettings).values({ storeId, ...data }).returning();
    return row;
  }

  async getAbandonedLeadsForRecovery(storeId: number, waitMinutes: number) {
    const { orders, aiConversations } = await import("@shared/schema");
    const cutoff = new Date(Date.now() - waitMinutes * 60 * 1000);
    // Get abandoned orders older than waitMinutes with no active AI conversation
    const candidates = await db
      .select({ id: orders.id, storeId: orders.storeId, customerPhone: orders.customerPhone, customerName: orders.customerName, rawProductName: orders.rawProductName, totalPrice: orders.totalPrice, createdAt: orders.createdAt })
      .from(orders)
      .where(and(eq(orders.storeId, storeId), eq(orders.status, "abandonné"), eq(orders.wasAbandoned, 1), lte(orders.createdAt, cutoff)));
    
    // Filter out those that already have an AI conversation
    const result = [];
    for (const o of candidates) {
      const [conv] = await db.select({ id: aiConversations.id }).from(aiConversations)
        .where(and(eq(aiConversations.storeId, storeId), eq(aiConversations.customerPhone, o.customerPhone)));
      if (!conv) result.push(o);
    }
    return result;
  }

  async getRecoveryStats(storeId: number) {
    const { orders } = await import("@shared/schema");
    const allAbandoned = await db.select({ id: orders.id, status: orders.status, totalPrice: orders.totalPrice })
      .from(orders)
      .where(and(eq(orders.storeId, storeId), eq(orders.wasAbandoned, 1)));
    
    const total = allAbandoned.length;
    const recovered = allAbandoned.filter(o => o.status === "confirme");
    const revenueRecovered = recovered.reduce((sum, o) => sum + (o.totalPrice || 0), 0);
    return { total, recovered: recovered.length, revenueRecovered };
  }

  async getAllStoresWithRecoveryEnabled() {
    const { recoverySettings } = await import("@shared/schema");
    return db.select().from(recoverySettings).where(eq(recoverySettings.enabled, 1));
  }

  // ── Landing Pages ─────────────────────────────────────────────────────────

  async getLandingPages(storeId: number) {
    const { landingPages } = await import("@shared/schema");
    return db.select().from(landingPages)
      .where(eq(landingPages.storeId, storeId))
      .orderBy(desc(landingPages.createdAt));
  }

  async getLandingPage(id: number, storeId: number) {
    const { landingPages } = await import("@shared/schema");
    const [row] = await db.select().from(landingPages)
      .where(and(eq(landingPages.id, id), eq(landingPages.storeId, storeId)));
    return row;
  }

  async getLandingPageBySlug(slug: string) {
    const { landingPages } = await import("@shared/schema");
    const [row] = await db.select().from(landingPages)
      .where(and(eq(landingPages.slug, slug), eq(landingPages.isActive, 1)));
    return row;
  }

  async slugExists(slug: string, excludeId?: number) {
    const { landingPages } = await import("@shared/schema");
    const rows = await db.select({ id: landingPages.id }).from(landingPages)
      .where(eq(landingPages.slug, slug));
    if (excludeId) return rows.some(r => r.id !== excludeId);
    return rows.length > 0;
  }

  async createLandingPage(storeId: number, data: {
    slug: string; productName: string; priceDH: number; description?: string;
    heroImageUrl?: string; featuresImageUrl?: string; proofImageUrl?: string;
    copy?: any; theme?: string; customColor?: string;
  }) {
    const { landingPages } = await import("@shared/schema");
    const [row] = await db.insert(landingPages).values({
      storeId,
      slug: data.slug,
      productName: data.productName,
      priceDH: Math.round(data.priceDH),
      description: data.description ?? "",
      heroImageUrl: data.heroImageUrl ?? "",
      featuresImageUrl: data.featuresImageUrl ?? "",
      proofImageUrl: data.proofImageUrl ?? "",
      copy: data.copy ?? {},
      theme: data.theme ?? "navy",
      customColor: data.customColor ?? "",
      isActive: 1,
      orderCount: 0,
    }).returning();
    return row;
  }

  async updateLandingPage(id: number, storeId: number, data: Partial<{
    slug: string; productName: string; priceDH: number; description: string;
    heroImageUrl: string; featuresImageUrl: string; proofImageUrl: string;
    copy: any; theme: string; customColor: string; isActive: number;
  }>) {
    const { landingPages } = await import("@shared/schema");
    const [row] = await db.update(landingPages)
      .set({ ...data, updatedAt: new Date() })
      .where(and(eq(landingPages.id, id), eq(landingPages.storeId, storeId)))
      .returning();
    return row;
  }

  async deleteLandingPage(id: number, storeId: number) {
    const { landingPages } = await import("@shared/schema");
    await db.delete(landingPages)
      .where(and(eq(landingPages.id, id), eq(landingPages.storeId, storeId)));
  }

  async incrementLandingPageOrderCount(id: number) {
    // Use raw SQL increment to avoid race conditions
    await db.execute(
      sql`UPDATE landing_pages SET order_count = COALESCE(order_count, 0) + 1 WHERE id = ${id}`
    );
  }
}

export const storage = new DatabaseStorage();

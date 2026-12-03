export interface CustomerProfile {
  id: string;
  phone: string;
  name: string;
  email: string;
  accountType: 'individual' | 'business';
  panNumber?: string;
  panStatus?: string;
  defaultAddress?: string;
  floorUnit?: string;
  landmark?: string;
  jobTag?: string;
  savedGstins?: SavedGstinRecord[];
  createdAt?: string;
  updatedAt?: string;
}

export interface SavedGstinRecord {
  id: string;
  userId: string;
  gstin: string;
  legalBusinessName: string;
  tradeName?: string;
  billingAddress: string;
  state: string;
  stateCode: string;
  pincode: string;
  isDefault: boolean;
  createdAt: string;
}

export interface SavedAddressRecord {
  id: string;
  userId: string;
  address: string;
  landmark?: string;
  floorUnit?: string;
  gateCode?: string;
  siteContactName: string;
  sitePhone: string;
  tradeType?: string;
  jobTag?: string;
  latitude: number;
  longitude: number;
  accessibleEntranceLatitude?: number;
  accessibleEntranceLongitude?: number;
  dropoffInstructions?: string;
  resolvedCityId?: string;
  resolvedZoneId?: string;
  resolvedDeliveryAreaId?: string;
  resolvedBoundaryVersionId?: string;
  serviceabilityStatus?: string;
  serviceabilityCheckedAt?: string;
  isDefault?: boolean;
  createdAt: string;
}

export type PrivacyConsentPurpose =
  | 'ORDER_FULFILLMENT'
  | 'DELIVERY_COMMUNICATION'
  | 'PROMOTIONAL_MARKETING'
  | 'ANALYTICS_OPTIMIZATION';

export interface PrivacyConsentRecord {
  purpose: PrivacyConsentPurpose;
  granted: boolean;
  consentVersion: string;
  source: string;
  updatedAt: string | null;
}

export interface DpdpDataExportBundle {
  exportedAt: string;
  legalRetentionNotice: string;
  profile: CustomerProfile;
  savedAddresses: SavedAddressRecord[];
  savedGstins: SavedGstinRecord[];
  consents: PrivacyConsentRecord[];
  ordersSummary: Array<{
    orderId: string;
    orderNumber: string;
    status: string;
    totalAmount: number;
    paymentMethod: string;
    placedAt: string;
  }>;
}

export interface DpdpErasureResult {
  requestId: string;
  status: 'COMPLETED' | 'BLOCKED_ACTIVE_LIABILITIES';
  blockedReason?: string;
  retainedFinancialRecordCount: number;
  anonymizedFields: string[];
  revokedSessionsCount: number;
  completedAt?: string;
  legalRetentionNotice: string;
}

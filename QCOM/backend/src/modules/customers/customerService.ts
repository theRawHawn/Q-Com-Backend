import { getPool, transaction } from '../../database/connection.js';
import {
  CustomerProfile,
  SavedGstinRecord,
  SavedAddressRecord,
  PrivacyConsentPurpose,
  PrivacyConsentRecord,
  DpdpDataExportBundle,
  DpdpErasureResult,
} from './customerTypes.js';
import { recordAuditEvent } from '../audit/auditService.js';
import { realtimeGateway } from '../realtime/websocketServer.js';
import { geoAdminService } from '../geo/geoAdminService.js';
import { GeoError, ServiceabilityCheckResult } from '../geo/geoTypes.js';
import { assertValidCoordinatePair } from '../geo/polygonValidator.js';
import { serviceabilityService } from '../geo/serviceabilityService.js';

const ALL_CONSENT_PURPOSES: PrivacyConsentPurpose[] = [
  'ORDER_FULFILLMENT',
  'DELIVERY_COMMUNICATION',
  'PROMOTIONAL_MARKETING',
  'ANALYTICS_OPTIMIZATION',
];

const DEFAULT_CONSENTS: Record<PrivacyConsentPurpose, boolean> = {
  ORDER_FULFILLMENT: true,
  DELIVERY_COMMUNICATION: true,
  PROMOTIONAL_MARKETING: false,
  ANALYTICS_OPTIMIZATION: false,
};

export class CustomerService {
  /**
   * Validates 15-character statutory GSTIN format
   */
  public validateGstinFormat(gstin: string): boolean {
    if (!gstin || typeof gstin !== 'string') return false;
    const clean = gstin.trim().toUpperCase();
    const gstinRegex = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
    return gstinRegex.test(clean);
  }

  /**
   * Retrieves customer profile by user ID from PostgreSQL
   */
  public async getProfile(userId: string): Promise<CustomerProfile | null> {
    const pool = getPool();
    const userRes = await pool.query(`
      SELECT id, phone, name, email, account_type, pan_number, pan_status, created_at, updated_at
      FROM users
      WHERE id = $1
      LIMIT 1
    `, [userId]);

    if (!userRes.rows || userRes.rows.length === 0) {
      return null;
    }

    const u = userRes.rows[0];

    // Fetch saved GSTINs
    const gstinsRes = await pool.query(`
      SELECT id, user_id, gstin, legal_business_name, trade_name, billing_address, state, state_code, pincode, is_default, created_at
      FROM saved_gstins
      WHERE user_id = $1
      ORDER BY is_default DESC, created_at DESC
    `, [userId]);

    const savedGstins: SavedGstinRecord[] = gstinsRes.rows.map(g => ({
      id: g.id,
      userId: g.user_id,
      gstin: g.gstin,
      legalBusinessName: g.legal_business_name,
      tradeName: g.trade_name || undefined,
      billingAddress: g.billing_address,
      state: g.state,
      stateCode: g.state_code,
      pincode: g.pincode,
      isDefault: g.is_default,
      createdAt: g.created_at?.toISOString() || new Date().toISOString(),
    }));

    // Fetch primary address
    const addrRes = await pool.query(`
      SELECT address, landmark, floor_unit, job_tag
      FROM saved_addresses
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT 1
    `, [userId]);

    const addr = addrRes.rows[0] || {};

    return {
      id: u.id,
      phone: u.phone,
      name: u.name || '',
      email: u.email || '',
      accountType: u.account_type || 'individual',
      panNumber: u.pan_number || undefined,
      panStatus: u.pan_status || undefined,
      defaultAddress: addr.address || undefined,
      floorUnit: addr.floor_unit || undefined,
      landmark: addr.landmark || undefined,
      jobTag: addr.job_tag || undefined,
      savedGstins,
      createdAt: u.created_at?.toISOString(),
      updatedAt: u.updated_at?.toISOString(),
    };
  }

  /**
   * Updates customer profile in PostgreSQL
   */
  public async updateProfile(
    userId: string,
    updates: {
      name?: string;
      email?: string;
      accountType?: 'individual' | 'business';
      defaultAddress?: string;
      floorUnit?: string;
      landmark?: string;
      jobTag?: string;
    }
  ): Promise<CustomerProfile> {
    const pool = getPool();

    await transaction(async (client) => {
      // Update users table
      const setParts: string[] = ['updated_at = NOW()'];
      const params: any[] = [userId];
      let paramIdx = 2;

      if (updates.name !== undefined) {
        setParts.push(`name = $${paramIdx++}`);
        params.push(updates.name);
      }
      if (updates.email !== undefined) {
        setParts.push(`email = $${paramIdx++}`);
        params.push(updates.email);
      }
      if (updates.accountType !== undefined) {
        setParts.push(`account_type = $${paramIdx++}`);
        params.push(updates.accountType);
      }

      await client.query(`
        UPDATE users
        SET ${setParts.join(', ')}
        WHERE id = $1
      `, params);

      // If address information provided, upsert saved_addresses
      if (updates.defaultAddress) {
        await client.query(`
          INSERT INTO saved_addresses (user_id, address, floor_unit, landmark, job_tag, site_contact_name, site_phone, latitude, longitude)
          VALUES ($1, $2, $3, $4, $5, COALESCE((SELECT name FROM users WHERE id = $1), 'Customer'), COALESCE((SELECT phone FROM users WHERE id = $1), ''), 12.9716, 77.5946)
        `, [
          userId,
          updates.defaultAddress,
          updates.floorUnit || null,
          updates.landmark || null,
          updates.jobTag || null,
        ]);
      }
    });

    const updated = await this.getProfile(userId);
    if (!updated) {
      throw new Error('Failed to load updated customer profile.');
    }
    return updated;
  }

  /**
   * Adds or updates a statutory GSTIN for the customer
   */
  public async addSavedGstin(
    userId: string,
    gstinData: {
      gstin: string;
      legalBusinessName: string;
      tradeName?: string;
      billingAddress: string;
      state: string;
      stateCode: string;
      pincode?: string;
      isDefault?: boolean;
    }
  ): Promise<{ savedGstin: SavedGstinRecord; allSavedGstins: SavedGstinRecord[] }> {
    if (!this.validateGstinFormat(gstinData.gstin)) {
      throw new Error(`Invalid statutory GSTIN format: ${gstinData.gstin}. Must be 15 alphanumeric characters.`);
    }

    const pool = getPool();
    const cleanGstin = gstinData.gstin.trim().toUpperCase();

    await transaction(async (client) => {
      // If marking as default, unset other defaults for this user
      if (gstinData.isDefault) {
        await client.query(`
          UPDATE saved_gstins
          SET is_default = FALSE
          WHERE user_id = $1
        `, [userId]);
      }

      // Check if this GSTIN already exists for this user
      const existing = await client.query(`
        SELECT id FROM saved_gstins
        WHERE user_id = $1 AND gstin = $2
        LIMIT 1
      `, [userId, cleanGstin]);

      if (existing.rows.length > 0) {
        await client.query(`
          UPDATE saved_gstins
          SET legal_business_name = $3,
              trade_name = $4,
              billing_address = $5,
              state = $6,
              state_code = $7,
              pincode = $8,
              is_default = $9
          WHERE id = $1 AND user_id = $2
        `, [
          existing.rows[0].id,
          userId,
          gstinData.legalBusinessName,
          gstinData.tradeName || null,
          gstinData.billingAddress,
          gstinData.state,
          gstinData.stateCode,
          gstinData.pincode || '560001',
          gstinData.isDefault ?? true,
        ]);
      } else {
        await client.query(`
          INSERT INTO saved_gstins (user_id, gstin, legal_business_name, trade_name, billing_address, state, state_code, pincode, is_default)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        `, [
          userId,
          cleanGstin,
          gstinData.legalBusinessName,
          gstinData.tradeName || null,
          gstinData.billingAddress,
          gstinData.state,
          gstinData.stateCode,
          gstinData.pincode || '560001',
          gstinData.isDefault ?? true,
        ]);
      }

      // Ensure user account_type is set to business
      await client.query(`
        UPDATE users
        SET account_type = 'business', updated_at = NOW()
        WHERE id = $1
      `, [userId]);
    });

    const fullProfile = await this.getProfile(userId);
    const allGstins = fullProfile?.savedGstins || [];
    const saved = allGstins.find(g => g.gstin === cleanGstin) || allGstins[0];

    return {
      savedGstin: saved,
      allSavedGstins: allGstins,
    };
  }

  /**
   * Retrieves current DPDP privacy consent states and consent history for the user.
   */
  public async getPrivacyConsents(userId: string): Promise<{
    consents: PrivacyConsentRecord[];
    history: Array<{
      purpose: string;
      granted: boolean;
      consentVersion: string;
      source: string;
      createdAt: string;
    }>;
  }> {
    const pool = getPool();
    const res = await pool.query(
      `SELECT purpose, granted, consent_version, source, updated_at
       FROM user_privacy_consents
       WHERE user_id = $1`,
      [userId]
    );
    const byPurpose = new Map<string, any>();
    for (const row of res.rows) {
      byPurpose.set(row.purpose, row);
    }

    const consents: PrivacyConsentRecord[] = ALL_CONSENT_PURPOSES.map((purpose) => {
      const existing = byPurpose.get(purpose);
      return {
        purpose,
        granted: existing ? Boolean(existing.granted) : DEFAULT_CONSENTS[purpose],
        consentVersion: existing?.consent_version || '1.0',
        source: existing?.source || 'DEFAULT_POLICY',
        updatedAt: existing?.updated_at ? new Date(existing.updated_at).toISOString() : null,
      };
    });

    const histRes = await pool.query(
      `SELECT purpose, granted, consent_version, source, created_at
       FROM user_privacy_consent_history
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [userId]
    );

    return {
      consents,
      history: histRes.rows.map((h) => ({
        purpose: h.purpose,
        granted: Boolean(h.granted),
        consentVersion: h.consent_version,
        source: h.source,
        createdAt: h.created_at instanceof Date ? h.created_at.toISOString() : String(h.created_at),
      })),
    };
  }

  /**
   * Updates granular DPDP privacy consents with append-only history and notification sync.
   */
  public async updatePrivacyConsents(
    userId: string,
    updates: Partial<Record<PrivacyConsentPurpose, boolean>>,
    meta: { source?: string; consentVersion?: string; ipAddress?: string; userAgent?: string } = {}
  ): Promise<PrivacyConsentRecord[]> {
    const source = meta.source || 'APP_PROFILE';
    const consentVersion = meta.consentVersion || '1.0';

    await transaction(async (client) => {
      for (const purpose of ALL_CONSENT_PURPOSES) {
        const val = updates[purpose];
        if (typeof val !== 'boolean') continue;

        await client.query(
          `INSERT INTO user_privacy_consents
             (user_id, purpose, granted, consent_version, source, ip_address, user_agent, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
           ON CONFLICT (user_id, purpose) DO UPDATE SET
             granted = EXCLUDED.granted,
             consent_version = EXCLUDED.consent_version,
             source = EXCLUDED.source,
             ip_address = EXCLUDED.ip_address,
             user_agent = EXCLUDED.user_agent,
             updated_at = NOW()`,
          [userId, purpose, val, consentVersion, source, meta.ipAddress || null, meta.userAgent || null]
        );

        await client.query(
          `INSERT INTO user_privacy_consent_history
             (user_id, purpose, granted, consent_version, source, ip_address, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
          [userId, purpose, val, consentVersion, source, meta.ipAddress || null]
        );

        if (purpose === 'PROMOTIONAL_MARKETING') {
          await client.query(
            `INSERT INTO notification_preferences (user_id, promotional_enabled, updated_at)
             VALUES ($1, $2, NOW())
             ON CONFLICT (user_id) DO UPDATE SET
               promotional_enabled = EXCLUDED.promotional_enabled,
               updated_at = NOW()`,
            [userId, val]
          ).catch(() => {});
        }
      }
    });

    await recordAuditEvent({
      actorId: userId,
      actorType: 'USER',
      action: 'DPDP_CONSENT_UPDATED',
      entityType: 'USER_PRIVACY_CONSENTS',
      entityId: userId,
      newState: updates,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    const latest = await this.getPrivacyConsents(userId);
    return latest.consents;
  }

  /**
   * Produces a DPDP portable personal-data export bundle for the authenticated user.
   */
  public async exportUserData(userId: string): Promise<DpdpDataExportBundle> {
    const profile = await this.getProfile(userId);
    if (!profile) {
      throw new Error('USER_NOT_FOUND');
    }

    const pool = getPool();
    const addrRes = await pool.query(
      `SELECT id, user_id, address, landmark, floor_unit, gate_code,
              site_contact_name, site_phone, trade_type, job_tag,
              latitude, longitude, accessible_entrance_latitude, accessible_entrance_longitude,
              dropoff_instructions, created_at
       FROM saved_addresses
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [userId]
    );
    const savedAddresses: SavedAddressRecord[] = addrRes.rows.map((a) => ({
      id: a.id,
      userId: a.user_id,
      address: a.address,
      landmark: a.landmark || undefined,
      floorUnit: a.floor_unit || undefined,
      gateCode: a.gate_code || undefined,
      siteContactName: a.site_contact_name,
      sitePhone: a.site_phone,
      tradeType: a.trade_type || undefined,
      jobTag: a.job_tag || undefined,
      latitude: Number(a.latitude),
      longitude: Number(a.longitude),
      accessibleEntranceLatitude: a.accessible_entrance_latitude != null ? Number(a.accessible_entrance_latitude) : undefined,
      accessibleEntranceLongitude: a.accessible_entrance_longitude != null ? Number(a.accessible_entrance_longitude) : undefined,
      dropoffInstructions: a.dropoff_instructions || undefined,
      createdAt: a.created_at instanceof Date ? a.created_at.toISOString() : String(a.created_at),
    }));

    const ordersRes = await pool.query(
      `SELECT id, order_number, status, total_amount, payment_method, placed_at
       FROM orders
       WHERE user_id = $1
       ORDER BY placed_at DESC
       LIMIT 100`,
      [userId]
    );
    const { consents } = await this.getPrivacyConsents(userId);

    return {
      exportedAt: new Date().toISOString(),
      legalRetentionNotice:
        'Under Indian GST, Income Tax, and Companies Act statutory retention obligations, issued tax invoices, credit notes, financial ledger journals, and COD settlement records are retained even after personal-profile anonymization.',
      profile,
      savedAddresses,
      savedGstins: profile.savedGstins || [],
      consents,
      ordersSummary: ordersRes.rows.map((o) => ({
        orderId: o.id,
        orderNumber: o.order_number,
        status: o.status,
        totalAmount: Number(o.total_amount),
        paymentMethod: o.payment_method,
        placedAt: o.placed_at instanceof Date ? o.placed_at.toISOString() : String(o.placed_at),
      })),
    };
  }

  /**
   * Executes DPDP personal-data erasure/anonymization while preserving immutable statutory tax/ledger records.
   * Blocks safely if user has open in-flight orders or unresolved COD cash liabilities.
   */
  public async requestAccountErasure(
    userId: string,
    options: { reason?: string; ipAddress?: string; userAgent?: string } = {}
  ): Promise<DpdpErasureResult> {
    const legalRetentionNotice =
      'Personal profile identifiers and device tokens have been erased/anonymized; statutory GST invoices, credit notes, order financial summaries, and ledger entries are retained as mandated by Indian tax and accounting law.';

    const outcome = await transaction(async (client) => {
      const userCheck = await client.query(
        `SELECT id, deleted_at, anonymized_at FROM users WHERE id = $1 FOR UPDATE`,
        [userId]
      );
      if (userCheck.rows.length === 0) {
        throw new Error('USER_NOT_FOUND');
      }

      const userOrdersRes = await client.query(
        `SELECT id, status FROM orders WHERE user_id = $1`,
        [userId]
      );
      const activeOrders = userOrdersRes.rows.filter(
        (o: any) => !['delivered', 'cancelled', 'returned', 'refunded'].includes(String(o.status))
      ).length;
      if (activeOrders > 0) {
        const blockedReason = `ACTIVE_ORDERS_PRESENT: ${activeOrders} in-flight order(s) must finish or be cancelled before erasure.`;
        const reqRes = await client.query(
          `INSERT INTO user_erasure_requests
             (user_id, status, reason, blocked_reason, retained_financial_record_count, anonymized_fields, requested_ip)
           VALUES ($1, 'BLOCKED_ACTIVE_LIABILITIES', $2, $3, 0, '[]'::jsonb, $4)
           RETURNING id`,
          [userId, options.reason || 'USER_REQUESTED_ERASURE', blockedReason, options.ipAddress || null]
        );
        return {
          requestId: reqRes.rows[0].id as string,
          status: 'BLOCKED_ACTIVE_LIABILITIES' as const,
          blockedReason,
          retainedFinancialRecordCount: 0,
          anonymizedFields: [],
          revokedSessionsCount: 0,
          legalRetentionNotice,
        };
      }

      // Check linked rider COD liabilities if user is also a delivery partner
      const riderRes = await client.query(
        `SELECT id, floating_cash_balance FROM riders WHERE user_id = $1 FOR UPDATE`,
        [userId]
      ).catch(() => ({ rows: [] as any[] }));

      if (riderRes.rows.length > 0) {
        const rider = riderRes.rows[0];
        const floatingCash = Number(rider.floating_cash_balance || 0);
        const riderRemitRes = await client.query(
          `SELECT status FROM cod_remittances WHERE rider_id = $1`,
          [rider.id]
        ).catch(() => ({ rows: [] as any[] }));
        const openRemits = riderRemitRes.rows.filter((r: any) =>
          ['SUBMITTED', 'RECEIVED', 'VERIFICATION_PENDING', 'DISPUTED'].includes(String(r.status))
        ).length;

        if (floatingCash > 0 || openRemits > 0) {
          const blockedReason = `UNRESOLVED_COD_LIABILITIES: floatingCash=${floatingCash.toFixed(2)}, openRemittances=${openRemits}. Settle COD cash before erasure.`;
          const reqRes = await client.query(
            `INSERT INTO user_erasure_requests
               (user_id, status, reason, blocked_reason, retained_financial_record_count, anonymized_fields, requested_ip)
             VALUES ($1, 'BLOCKED_ACTIVE_LIABILITIES', $2, $3, 0, '[]'::jsonb, $4)
             RETURNING id`,
            [userId, options.reason || 'USER_REQUESTED_ERASURE', blockedReason, options.ipAddress || null]
          );
          return {
            requestId: reqRes.rows[0].id as string,
            status: 'BLOCKED_ACTIVE_LIABILITIES' as const,
            blockedReason,
            retainedFinancialRecordCount: 0,
            anonymizedFields: [],
            revokedSessionsCount: 0,
            legalRetentionNotice,
          };
        }
      }

      // Count statutory records strictly preserved under tax/ledger retention laws
      const orderIds = userOrdersRes.rows.map((o: any) => o.id);
      let invoicesCount = 0;
      if (orderIds.length > 0) {
        const invoicesRes = await client.query(
          `SELECT id FROM invoices WHERE order_id = ANY($1::uuid[])`,
          [orderIds]
        ).catch(() => ({ rows: [] as any[] }));
        invoicesCount = invoicesRes.rows.length;
      }
      const retainedFinancialRecordCount = userOrdersRes.rows.length + invoicesCount;

      const anonymizedPhone = `DEL-${userId.replace(/-/g, '').slice(0, 15)}`;
      const anonymizedFields = [
        'users.name',
        'users.phone',
        'users.email',
        'users.pan_number',
        'saved_addresses',
        'saved_gstins',
        'user_device_tokens',
      ];

      await client.query(
        `UPDATE users
         SET name = 'Deleted User',
             phone = $2,
             email = NULL,
             pan_number = NULL,
             is_phone_verified = FALSE,
             is_suspended = TRUE,
             suspension_reason = 'DPDP_USER_ERASURE',
             deleted_at = COALESCE(deleted_at, NOW()),
             anonymized_at = NOW(),
             deletion_reason = $3,
             updated_at = NOW()
         WHERE id = $1`,
        [userId, anonymizedPhone, options.reason || 'USER_REQUESTED_DPDP_ERASURE']
      );

      await client.query(`DELETE FROM saved_addresses WHERE user_id = $1`, [userId]);
      await client.query(`DELETE FROM saved_gstins WHERE user_id = $1`, [userId]);
      await client.query(
        `DELETE FROM cart_items WHERE cart_id IN (SELECT id FROM carts WHERE user_id = $1)`,
        [userId]
      ).catch(() => {});
      await client.query(`DELETE FROM carts WHERE user_id = $1`, [userId]).catch(() => {});
      await client.query(
        `UPDATE user_device_tokens SET is_active = FALSE WHERE user_id = $1`,
        [userId]
      ).catch(() => {});
      await client.query(
        `UPDATE user_privacy_consents SET granted = FALSE, updated_at = NOW() WHERE user_id = $1`,
        [userId]
      );
      await client.query(
        `UPDATE notification_preferences
         SET push_enabled = FALSE, transactional_enabled = FALSE, delivery_enabled = FALSE, promotional_enabled = FALSE, updated_at = NOW()
         WHERE user_id = $1`,
        [userId]
      ).catch(() => {});

      const revSessRes = await client.query(
        `UPDATE auth_sessions
         SET status = 'REVOKED', revoked_at = NOW()
         WHERE user_id = $1 AND status = 'ACTIVE'
         RETURNING id`,
        [userId]
      );
      await client.query(
        `UPDATE refresh_tokens
         SET is_revoked = TRUE, revoked_at = NOW()
         WHERE user_id = $1 AND is_revoked = FALSE`,
        [userId]
      );

      const reqRes = await client.query(
        `INSERT INTO user_erasure_requests
           (user_id, status, reason, retained_financial_record_count, anonymized_fields, requested_ip, completed_at)
         VALUES ($1, 'COMPLETED', $2, $3, $4::jsonb, $5, NOW())
         RETURNING id, completed_at`,
        [
          userId,
          options.reason || 'USER_REQUESTED_DPDP_ERASURE',
          retainedFinancialRecordCount,
          JSON.stringify(anonymizedFields),
          options.ipAddress || null,
        ]
      );

      return {
        requestId: reqRes.rows[0].id as string,
        status: 'COMPLETED' as const,
        retainedFinancialRecordCount,
        anonymizedFields,
        revokedSessionsCount: revSessRes.rows.length,
        completedAt: reqRes.rows[0].completed_at instanceof Date
          ? reqRes.rows[0].completed_at.toISOString()
          : new Date().toISOString(),
        legalRetentionNotice,
      };
    });

    if (outcome.status === 'COMPLETED') {
      realtimeGateway.handleUserLogoutAll(userId);
      await recordAuditEvent({
        actorId: userId,
        actorType: 'USER',
        action: 'DPDP_ACCOUNT_ERASURE_COMPLETED',
        entityType: 'USER_ERASURE_REQUEST',
        entityId: outcome.requestId,
        newState: {
          retainedFinancialRecordCount: outcome.retainedFinancialRecordCount,
          revokedSessionsCount: outcome.revokedSessionsCount,
        },
        ipAddress: options.ipAddress,
        userAgent: options.userAgent,
      });
    } else {
      await recordAuditEvent({
        actorId: userId,
        actorType: 'USER',
        action: 'DPDP_ACCOUNT_ERASURE_BLOCKED',
        entityType: 'USER_ERASURE_REQUEST',
        entityId: outcome.requestId,
        newState: { blockedReason: outcome.blockedReason },
        ipAddress: options.ipAddress,
        userAgent: options.userAgent,
      });
    }

    return outcome;
  }

  private mapAddressRow(a: any): SavedAddressRecord {
    return {
      id: a.id,
      userId: a.user_id,
      address: a.address,
      landmark: a.landmark || undefined,
      floorUnit: a.floor_unit || undefined,
      gateCode: a.gate_code || undefined,
      siteContactName: a.site_contact_name,
      sitePhone: a.site_phone,
      tradeType: a.trade_type || undefined,
      jobTag: a.job_tag || undefined,
      latitude: Number(a.latitude),
      longitude: Number(a.longitude),
      accessibleEntranceLatitude:
        a.accessible_entrance_latitude != null ? Number(a.accessible_entrance_latitude) : undefined,
      accessibleEntranceLongitude:
        a.accessible_entrance_longitude != null ? Number(a.accessible_entrance_longitude) : undefined,
      dropoffInstructions: a.dropoff_instructions || undefined,
      resolvedCityId: a.resolved_city_id || undefined,
      resolvedZoneId: a.resolved_zone_id || undefined,
      resolvedDeliveryAreaId: a.resolved_delivery_area_id || undefined,
      resolvedBoundaryVersionId: a.resolved_boundary_version_id || undefined,
      serviceabilityStatus: a.serviceability_status || 'UNVERIFIED',
      serviceabilityCheckedAt: a.serviceability_checked_at
        ? new Date(a.serviceability_checked_at).toISOString()
        : undefined,
      isDefault: Boolean(a.is_default),
      createdAt: a.created_at instanceof Date ? a.created_at.toISOString() : String(a.created_at),
    };
  }

  public async listSavedAddresses(userId: string): Promise<SavedAddressRecord[]> {
    const pool = getPool();
    const res = await pool.query(
      `SELECT * FROM saved_addresses WHERE user_id = $1 ORDER BY is_default DESC, created_at DESC`,
      [userId]
    );
    return res.rows.map((r) => this.mapAddressRow(r));
  }

  public async createSavedAddress(
    userId: string,
    input: {
      address: string;
      landmark?: string;
      floorUnit?: string;
      gateCode?: string;
      siteContactName?: string;
      sitePhone?: string;
      tradeType?: string;
      jobTag?: string;
      latitude: number;
      longitude: number;
      stateCode?: string;
      isDefault?: boolean;
      allowUnserviceableSave?: boolean;
    }
  ): Promise<{ savedAddress: SavedAddressRecord; serviceability: ServiceabilityCheckResult | null }> {
    const addressText = String(input.address || '').trim();
    if (!addressText) {
      throw new GeoError('MISSING_ADDRESS', 'address is required.', 400);
    }
    const { lat, lng } = assertValidCoordinatePair(input.latitude, input.longitude);

    const geoActive = await geoAdminService.isGeographyEnforcementActive();
    let svcResult: ServiceabilityCheckResult | null = null;
    if (geoActive) {
      svcResult = await serviceabilityService.checkServiceability({
        latitude: lat,
        longitude: lng,
        userId,
        bypassCache: true,
      });
      if (!svcResult.serviceable && !input.allowUnserviceableSave) {
        throw new GeoError(svcResult.reasonCode, svcResult.message, 422, svcResult.reasonCode);
      }
    }

    const row = await transaction(async (client) => {
      if (input.isDefault) {
        await client.query(`UPDATE saved_addresses SET is_default = FALSE WHERE user_id = $1`, [userId]);
      }
      const res = await client.query(
        `INSERT INTO saved_addresses (
           user_id, address, landmark, floor_unit, gate_code,
           site_contact_name, site_phone, trade_type, job_tag,
           latitude, longitude, state_code, is_default,
           resolved_city_id, resolved_zone_id, resolved_delivery_area_id, resolved_boundary_version_id,
           serviceability_status, serviceability_checked_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           COALESCE($6, (SELECT COALESCE(name, 'Customer') FROM users WHERE id = $1)),
           COALESCE($7, (SELECT COALESCE(phone, '') FROM users WHERE id = $1)),
           $8, $9,
           $10, $11, COALESCE($12, '29'), $13,
           $14, $15, $16, $17,
           $18, $19
         )
         RETURNING *`,
        [
          userId,
          addressText,
          input.landmark || null,
          input.floorUnit || null,
          input.gateCode || null,
          input.siteContactName || null,
          input.sitePhone || null,
          input.tradeType || null,
          input.jobTag || null,
          lat,
          lng,
          input.stateCode || null,
          Boolean(input.isDefault),
          svcResult?.city?.id || null,
          svcResult?.operationalZone?.id || null,
          svcResult?.deliveryArea?.id || null,
          svcResult?.deliveryArea?.boundaryVersionId || null,
          svcResult ? svcResult.reasonCode : 'UNVERIFIED',
          svcResult ? new Date() : null,
        ]
      );
      return res.rows[0];
    });

    return {
      savedAddress: this.mapAddressRow(row),
      serviceability: svcResult,
    };
  }

  public async updateSavedAddress(
    userId: string,
    addressId: string,
    updates: {
      address?: string;
      landmark?: string;
      floorUnit?: string;
      gateCode?: string;
      siteContactName?: string;
      sitePhone?: string;
      latitude?: number;
      longitude?: number;
      isDefault?: boolean;
      allowUnserviceableSave?: boolean;
    }
  ): Promise<{ savedAddress: SavedAddressRecord; serviceability: ServiceabilityCheckResult | null }> {
    const pool = getPool();
    const existingRes = await pool.query(`SELECT * FROM saved_addresses WHERE id = $1`, [addressId]);
    if (existingRes.rows.length === 0) {
      throw new GeoError('ADDRESS_NOT_FOUND', 'Saved address not found.', 404);
    }
    const existing = existingRes.rows[0];
    if (existing.user_id !== userId) {
      throw new GeoError('ADDRESS_ACCESS_DENIED', 'Access forbidden: Address belongs to another customer.', 403);
    }

    const nextLat = updates.latitude !== undefined ? updates.latitude : Number(existing.latitude);
    const nextLng = updates.longitude !== undefined ? updates.longitude : Number(existing.longitude);
    const { lat, lng } = assertValidCoordinatePair(nextLat, nextLng);

    const geoActive = await geoAdminService.isGeographyEnforcementActive();
    let svcResult: ServiceabilityCheckResult | null = null;
    if (geoActive) {
      svcResult = await serviceabilityService.checkServiceability({
        latitude: lat,
        longitude: lng,
        userId,
        bypassCache: true,
      });
      if (!svcResult.serviceable && !updates.allowUnserviceableSave) {
        throw new GeoError(svcResult.reasonCode, svcResult.message, 422, svcResult.reasonCode);
      }
    }

    const updated = await transaction(async (client) => {
      if (updates.isDefault) {
        await client.query(`UPDATE saved_addresses SET is_default = FALSE WHERE user_id = $1`, [userId]);
      }
      const res = await client.query(
        `UPDATE saved_addresses
            SET address = COALESCE($3, address),
                landmark = COALESCE($4, landmark),
                floor_unit = COALESCE($5, floor_unit),
                gate_code = COALESCE($6, gate_code),
                site_contact_name = COALESCE($7, site_contact_name),
                site_phone = COALESCE($8, site_phone),
                latitude = $9,
                longitude = $10,
                is_default = COALESCE($11, is_default),
                resolved_city_id = $12,
                resolved_zone_id = $13,
                resolved_delivery_area_id = $14,
                resolved_boundary_version_id = $15,
                serviceability_status = $16,
                serviceability_checked_at = $17,
                updated_at = NOW()
          WHERE id = $1 AND user_id = $2
          RETURNING *`,
        [
          addressId,
          userId,
          updates.address !== undefined ? String(updates.address).trim() : null,
          updates.landmark ?? null,
          updates.floorUnit ?? null,
          updates.gateCode ?? null,
          updates.siteContactName ?? null,
          updates.sitePhone ?? null,
          lat,
          lng,
          updates.isDefault ?? null,
          svcResult?.city?.id || existing.resolved_city_id || null,
          svcResult?.operationalZone?.id || existing.resolved_zone_id || null,
          svcResult?.deliveryArea?.id || existing.resolved_delivery_area_id || null,
          svcResult?.deliveryArea?.boundaryVersionId || existing.resolved_boundary_version_id || null,
          svcResult ? svcResult.reasonCode : existing.serviceability_status || 'UNVERIFIED',
          svcResult ? new Date() : existing.serviceability_checked_at || null,
        ]
      );
      return res.rows[0];
    });

    return {
      savedAddress: this.mapAddressRow(updated),
      serviceability: svcResult,
    };
  }

  public async selectSavedAddress(
    userId: string,
    addressId: string
  ): Promise<{ savedAddress: SavedAddressRecord; serviceability: ServiceabilityCheckResult | null }> {
    const pool = getPool();
    const existingRes = await pool.query(`SELECT * FROM saved_addresses WHERE id = $1`, [addressId]);
    if (existingRes.rows.length === 0) {
      throw new GeoError('ADDRESS_NOT_FOUND', 'Saved address not found.', 404);
    }
    const existing = existingRes.rows[0];
    if (existing.user_id !== userId) {
      throw new GeoError('ADDRESS_ACCESS_DENIED', 'Access forbidden: Address belongs to another customer.', 403);
    }

    const { lat, lng } = assertValidCoordinatePair(Number(existing.latitude), Number(existing.longitude));
    const geoActive = await geoAdminService.isGeographyEnforcementActive();
    let svcResult: ServiceabilityCheckResult | null = null;

    if (geoActive) {
      svcResult = await serviceabilityService.checkServiceability({
        latitude: lat,
        longitude: lng,
        userId,
        bypassCache: true,
      });
      await pool.query(
        `UPDATE saved_addresses
            SET resolved_city_id = $2,
                resolved_zone_id = $3,
                resolved_delivery_area_id = $4,
                resolved_boundary_version_id = $5,
                serviceability_status = $6,
                serviceability_checked_at = NOW(),
                updated_at = NOW()
          WHERE id = $1`,
        [
          addressId,
          svcResult.city?.id || null,
          svcResult.operationalZone?.id || null,
          svcResult.deliveryArea?.id || null,
          svcResult.deliveryArea?.boundaryVersionId || null,
          svcResult.reasonCode,
        ]
      );

      if (!svcResult.serviceable) {
        throw new GeoError(svcResult.reasonCode, svcResult.message, 422, svcResult.reasonCode);
      }
    }

    const updated = await transaction(async (client) => {
      await client.query(`UPDATE saved_addresses SET is_default = FALSE WHERE user_id = $1`, [userId]);
      const res = await client.query(
        `UPDATE saved_addresses SET is_default = TRUE, updated_at = NOW() WHERE id = $1 AND user_id = $2 RETURNING *`,
        [addressId, userId]
      );
      return res.rows[0];
    });

    return {
      savedAddress: this.mapAddressRow(updated),
      serviceability: svcResult,
    };
  }

  public async deleteSavedAddress(userId: string, addressId: string): Promise<void> {
    const pool = getPool();
    const existingRes = await pool.query(`SELECT id, user_id FROM saved_addresses WHERE id = $1`, [addressId]);
    if (existingRes.rows.length === 0) {
      throw new GeoError('ADDRESS_NOT_FOUND', 'Saved address not found.', 404);
    }
    if (existingRes.rows[0].user_id !== userId) {
      throw new GeoError('ADDRESS_ACCESS_DENIED', 'Access forbidden: Address belongs to another customer.', 403);
    }
    await pool.query(`DELETE FROM saved_addresses WHERE id = $1 AND user_id = $2`, [addressId, userId]);
  }
}

export const customerService = new CustomerService();

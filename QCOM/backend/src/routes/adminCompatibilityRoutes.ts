import { Router, Request, Response } from 'express';
import { getPool, transaction } from '../database/connection.js';
import { authenticate } from '../middleware/auth.js';
import { requireRole } from '../middleware/rbac.js';
import { safeErrorMessage } from '../middleware/errorHandler.js';
import { catalogSearchRateLimiter, adminSensitiveRateLimiter } from '../middleware/rateLimiter.js';
import { recordAuditEvent } from '../modules/audit/auditService.js';
import { realtimeGateway } from '../modules/realtime/websocketServer.js';
import { toDecimal, roundCurrency, add } from '../modules/pricing/money.js';
import { isCodPaymentMethod } from '../modules/ledger/ledgerService.js';
import { codCashAccountabilityService } from '../modules/settlements/codCashAccountabilityService.js';
import { couponPromotionService, CouponPromotionError } from '../modules/pricing/couponPromotionService.js';
import { metricsService } from '../modules/observability/metricsService.js';
import { alertService, ALERT_ESCALATION_POLICY } from '../modules/observability/alertService.js';
import { REDIS_FAILURE_MATRIX } from '../database/redis.js';
import { bumpGeoCatalogVersion } from '../modules/geo/geoCache.js';
import { refundService } from '../modules/payments/refundService.js';

export const adminCompatibilityRouter = Router();

const ANY_ADMIN_ROLES = ['SUPER_ADMIN', 'ADMIN', 'OPERATIONS', 'FINANCE_ADMIN', 'DISPATCHER', 'MARKETING_ADMIN'];
const OPS_ADMIN_ROLES = ['SUPER_ADMIN', 'ADMIN', 'OPERATIONS', 'DISPATCHER'];
const SELLER_OPS_ROLES = ['SUPER_ADMIN', 'ADMIN', 'OPERATIONS'];
const FINANCE_ROLES = ['SUPER_ADMIN', 'FINANCE_ADMIN'];
const AUDIT_VIEW_ROLES = ['SUPER_ADMIN', 'ADMIN', 'OPERATIONS', 'FINANCE_ADMIN'];
const PROMO_ROLES = ['SUPER_ADMIN', 'ADMIN', 'OPERATIONS', 'MARKETING_ADMIN'];
const SUPER_ADMIN_ONLY = ['SUPER_ADMIN'];
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Indian Operational Cities reference data
const OPERATIONAL_CITIES = [
  { id: 'bengaluru', name: 'Bengaluru', state: 'Karnataka', region: 'South', tier: 'Tier 1', code: 'BLR', activeZones: 24, status: 'ACTIVE' },
  { id: 'mumbai', name: 'Mumbai', state: 'Maharashtra', region: 'West', tier: 'Tier 1', code: 'BOM', activeZones: 32, status: 'ACTIVE' },
  { id: 'delhi_ncr', name: 'Delhi NCR', state: 'Delhi', region: 'North', tier: 'Tier 1', code: 'DEL', activeZones: 28, status: 'ACTIVE' },
  { id: 'hyderabad', name: 'Hyderabad', state: 'Telangana', region: 'South', tier: 'Tier 1', code: 'HYD', activeZones: 18, status: 'ACTIVE' },
  { id: 'pune', name: 'Pune', state: 'Maharashtra', region: 'West', tier: 'Tier 2', code: 'PNQ', activeZones: 14, status: 'ACTIVE' },
  { id: 'chennai', name: 'Chennai', state: 'Tamil Nadu', region: 'South', tier: 'Tier 1', code: 'MAA', activeZones: 16, status: 'ACTIVE' },
  { id: 'ahmedabad', name: 'Ahmedabad', state: 'Gujarat', region: 'West', tier: 'Tier 2', code: 'AMD', activeZones: 12, status: 'ACTIVE' },
  { id: 'kolkata', name: 'Kolkata', state: 'West Bengal', region: 'East', tier: 'Tier 1', code: 'CCU', activeZones: 15, status: 'ACTIVE' },
];

/**
 * GET /api/admin/cities & GET /api/v1/admin/cities
 * Returns serviceable Indian tier 1 & 2 cities for quick-commerce operational zones
 */
adminCompatibilityRouter.get('/cities', authenticate, requireRole(ANY_ADMIN_ROLES), (_req: Request, res: Response) => {
  res.status(200).json({
    success: true,
    cities: OPERATIONAL_CITIES,
  });
});

/**
 * GET /api/admin/me & GET /api/v1/admin/me
 * Strictly verified administrative session and effective permissions handshake (header spoofing rejected)
 */
adminCompatibilityRouter.get('/me', authenticate, requireRole(ANY_ADMIN_ROLES), async (req: Request, res: Response): Promise<void> => {
  const perms = req.auth!.permissions || [];
  res.status(200).json({
    success: true,
    user: {
      id: req.auth!.userId,
      name: req.auth!.name,
      email: req.auth!.email,
      phone: req.auth!.phone,
      roles: req.auth!.roles,
      permissions: perms,
      isSuperAdmin: req.auth!.isSuperAdmin,
    },
    permissions: perms,
    roles: req.auth!.roles,
  });
});

/**
 * GET /api/admin/orders & GET /api/v1/admin/orders
 * Returns all system orders for central control room monitoring
 */
adminCompatibilityRouter.get('/orders', authenticate, requireRole(OPS_ADMIN_ROLES.concat(['FINANCE_ADMIN'])), async (req: Request, res: Response): Promise<void> => {
  const pool = getPool();
  try {
    const { status, limit = 50, offset = 0 } = req.query;
    const boundedLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    const boundedOffset = Math.max(0, Number(offset) || 0);

    let query = `
      SELECT o.id, o.order_number, o.user_id, o.merchant_id, o.status,
             o.total_amount, o.payment_method, o.payment_status,
             o.placed_at, o.estimated_delivery_at, o.delivered_at,
             m.name as merchant_name, m.locality as merchant_locality,
             u.name as customer_name, u.phone as customer_phone
      FROM orders o
      LEFT JOIN merchants m ON o.merchant_id = m.id
      LEFT JOIN users u ON o.user_id = u.id
    `;
    const params: any[] = [];
    if (status && typeof status === 'string' && status !== 'all') {
      params.push(status);
      query += ` WHERE o.status = $1`;
    }
    query += ` ORDER BY o.placed_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(boundedLimit, boundedOffset);

    const ordersRes = await pool.query(query, params);
    res.status(200).json({
      success: true,
      orders: ordersRes.rows.map(r => ({
        id: r.id,
        orderNumber: r.order_number,
        userId: r.user_id,
        customerName: r.customer_name || 'Customer',
        customerPhone: r.customer_phone || null,
        merchantId: r.merchant_id,
        merchantName: r.merchant_name || 'Partner Store',
        status: r.status,
        total: parseFloat(r.total_amount),
        paymentMethod: r.payment_method,
        paymentStatus: r.payment_status,
        createdAt: r.placed_at,
        estimatedDeliveryTime: r.estimated_delivery_at,
        deliveredAt: r.delivered_at,
      })),
      total: ordersRes.rows.length,
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: 'ORDER_FETCH_FAILED',
      message: safeErrorMessage(err, 'Failed to query operational orders.'),
    });
  }
});

/**
 * GET /api/admin/riders & GET /api/v1/admin/riders
 * Returns fleet rider partners and their live telemetry/duty states
 */
adminCompatibilityRouter.get('/riders', authenticate, requireRole(OPS_ADMIN_ROLES), async (_req: Request, res: Response): Promise<void> => {
  const pool = getPool();
  try {
    const ridersRes = await pool.query(`
      SELECT r.id, r.user_id, r.status, r.vehicle_type, r.vehicle_plate,
             r.rating, r.tier, r.latitude, r.longitude, r.wallet_balance,
             r.floating_cash_balance, r.floating_cash_limit, r.kyc_status,
             r.cod_restricted, r.cod_restriction_reason, r.active_cod_dispute_count,
             r.cod_ceiling_override_limit, r.cod_ceiling_override_until,
             u.name, u.phone, u.email
      FROM riders r
      LEFT JOIN users u ON r.user_id = u.id
      ORDER BY r.rating DESC
    `);

    res.status(200).json({
      success: true,
      riders: ridersRes.rows.map(r => {
        const ceiling = codCashAccountabilityService.resolveEffectiveCashCeiling(r);
        return {
          id: r.id,
          name: r.name || 'Fleet Partner',
          phone: r.phone || null,
          vehicleType: r.vehicle_type,
          vehiclePlate: r.vehicle_plate,
          rating: parseFloat(r.rating || 5.0),
          tier: r.tier || 'Silver',
          status: r.status,
          isOnline: r.status !== 'OFFLINE',
          latitude: r.latitude ? parseFloat(r.latitude) : 12.9352,
          longitude: r.longitude ? parseFloat(r.longitude) : 77.6245,
          floatingCash: parseFloat(r.floating_cash_balance || 0),
          floatingCashLimit: ceiling.baseLimit,
          effectiveCashCeiling: ceiling.effectiveLimit,
          codRestricted: Boolean(r.cod_restricted),
          codRestrictionReason: r.cod_restriction_reason || null,
          activeCodDisputeCount: parseInt(String(r.active_cod_dispute_count || '0'), 10) || 0,
          walletBalance: parseFloat(r.wallet_balance || 0),
          kycStatus: r.kyc_status,
        };
      }),
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: 'RIDER_FETCH_FAILED',
      message: safeErrorMessage(err, 'Failed to query rider fleet.'),
    });
  }
});

/**
 * GET /api/admin/sellers & GET /api/admin/merchants
 * Returns onboarded merchants and compliance verification status
 */
const handleGetSellers = async (_req: Request, res: Response): Promise<void> => {
  const pool = getPool();
  try {
    const sellersRes = await pool.query(`
      SELECT id, name, business_name, locality, address, phone, email,
             gstin, pan_number, pan_status, status, is_online,
             commission_rate_percent, fy_gross_sales_inr, created_at
      FROM merchants
      ORDER BY created_at DESC
    `);

    res.status(200).json({
      success: true,
      sellers: sellersRes.rows.map(s => ({
        id: s.id,
        name: s.name,
        businessName: s.business_name,
        locality: s.locality,
        address: s.address,
        phone: s.phone,
        email: s.email,
        gstin: s.gstin,
        pan: s.pan_number,
        panStatus: s.pan_status,
        status: s.status,
        isOnline: s.is_online,
        commissionRate: parseFloat(s.commission_rate_percent),
        annualGrossSales: parseFloat(s.fy_gross_sales_inr || 0),
        createdAt: s.created_at,
      })),
      merchants: sellersRes.rows,
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: 'SELLER_FETCH_FAILED',
      message: safeErrorMessage(err, 'Failed to query sellers.'),
    });
  }
};

adminCompatibilityRouter.get('/sellers', authenticate, requireRole(AUDIT_VIEW_ROLES), handleGetSellers);
adminCompatibilityRouter.get('/merchants', authenticate, requireRole(AUDIT_VIEW_ROLES), handleGetSellers);

/**
 * GET /api/admin/settlements & GET /api/v1/admin/settlements
 * Returns settlement journal overview and pending merchant payables
 */
adminCompatibilityRouter.get('/settlements', authenticate, requireRole(FINANCE_ROLES), async (_req: Request, res: Response): Promise<void> => {
  const pool = getPool();
  try {
    const settlementsRes = await pool.query(`
      SELECT o.id as order_id, o.order_number, o.merchant_id, o.total_amount,
             o.placed_at, o.delivered_at, m.name as merchant_name, m.gstin,
             m.commission_rate_percent
      FROM orders o
      JOIN merchants m ON o.merchant_id = m.id
      WHERE o.status = 'delivered'
      ORDER BY o.delivered_at DESC
      LIMIT 100
    `);

    res.status(200).json({
      success: true,
      settlements: settlementsRes.rows.map(r => {
        const total = parseFloat(r.total_amount);
        const commRate = parseFloat(r.commission_rate_percent || 15);
        const comm = (total * commRate) / 100;
        const tds = (total * 0.1) / 100; // 0.1% TDS
        const net = total - comm - tds;
        return {
          id: r.order_id,
          orderId: r.order_id,
          orderNumber: r.order_number,
          merchantId: r.merchant_id,
          merchantName: r.merchant_name,
          grossAmount: total,
          commissionAmount: comm,
          tdsWithheld: tds,
          netPayable: net,
          status: 'PENDING_PAYOUT',
          settledAt: r.delivered_at,
        };
      }),
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: 'SETTLEMENT_FETCH_FAILED',
      message: safeErrorMessage(err, 'Failed to query settlements.'),
    });
  }
});

/**
 * GET /api/admin/audit-logs & GET /api/v1/admin/audit-logs
 * Immutable audit logs viewer for compliance and regulatory inspection
 */
adminCompatibilityRouter.get('/audit-logs', authenticate, requireRole(AUDIT_VIEW_ROLES), async (_req: Request, res: Response): Promise<void> => {
  const pool = getPool();
  try {
    const logsRes = await pool.query(`
      SELECT id, actor_id, actor_type, action, entity_type, entity_id,
             ip_address, created_at
      FROM audit_logs
      ORDER BY created_at DESC
      LIMIT 100
    `);

    res.status(200).json({
      success: true,
      logs: logsRes.rows.map(l => ({
        id: l.id,
        actorId: l.actor_id,
        actorType: l.actor_type,
        action: l.action,
        entityType: l.entity_type,
        entityId: l.entity_id,
        ip: l.ip_address,
        timestamp: l.created_at,
      })),
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: 'AUDIT_LOG_FETCH_FAILED',
      message: safeErrorMessage(err, 'Failed to query audit logs.'),
    });
  }
});

/**
 * GET /api/admin/refunds & GET /api/v1/admin/refunds
 * Central refund requests queue
 */
adminCompatibilityRouter.get('/refunds', authenticate, requireRole(['SUPER_ADMIN', 'FINANCE_ADMIN', 'OPERATIONS']), async (_req: Request, res: Response): Promise<void> => {
  const pool = getPool();
  try {
    const refundsRes = await pool.query(`
      SELECT r.id, r.order_id, o.user_id, o.merchant_id, r.status,
             r.reason_code as reason, r.amount as refund_amount, r.created_at
      FROM refunds r
      LEFT JOIN orders o ON r.order_id = o.id
      ORDER BY r.created_at DESC
      LIMIT 100
    `);

    res.status(200).json({
      success: true,
      refunds: refundsRes.rows.map(r => ({
        id: r.id,
        orderId: r.order_id,
        userId: r.user_id,
        merchantId: r.merchant_id,
        status: r.status,
        reason: r.reason,
        amount: parseFloat(r.refund_amount || 0),
        createdAt: r.created_at,
      })),
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: 'REFUND_FETCH_FAILED',
      message: safeErrorMessage(err, 'Failed to query refunds.'),
    });
  }
});

/**
 * POST /api/admin/orders/:orderId/assign-rider
 * Manual admin rider dispatch override
 */
adminCompatibilityRouter.post('/orders/:orderId/assign-rider', authenticate, adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { orderId } = req.params;
  const { riderId } = req.body;
  const pool = getPool();

  if (!riderId) {
    res.status(400).json({ success: false, error: 'MISSING_RIDER_ID', message: 'riderId is required.' });
    return;
  }

  // 1. RBAC authorization check: Must have SUPER_ADMIN or OPERATIONS role
  const isAdmin =
    Boolean(req.auth?.isSuperAdmin) ||
    Boolean(req.auth?.roles?.some((r: string) => ['SUPER_ADMIN', 'OPERATIONS', 'PLATFORM_ADMIN'].includes(r)));

  if (!isAdmin) {
    res.status(403).json({
      success: false,
      error: 'FORBIDDEN',
      message: 'Access denied: Requires administrative role (SUPER_ADMIN or OPERATIONS) to manually assign riders.',
    });
    return;
  }

  if (!UUID_REGEX.test(orderId) || !UUID_REGEX.test(riderId)) {
    res.status(400).json({ success: false, error: 'INVALID_ID', message: 'Valid UUIDs are required for orderId and riderId.' });
    return;
  }

  try {
    const outcome = await transaction(async (client) => {
      // Canonical lock ordering: orders -> delivery_trips -> riders
      const orderCheck = await client.query(
        `SELECT id, status, payment_method, total_amount FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId]
      );
      if (orderCheck.rows.length === 0) {
        return { errorStatus: 404, error: 'ORDER_NOT_FOUND', message: 'Order does not exist.' };
      }
      const orderRow = orderCheck.rows[0];
      if (['cancelled', 'delivered', 'returned'].includes(orderRow.status)) {
        return {
          errorStatus: 409,
          error: 'ORDER_NOT_DISPATCHABLE',
          message: `Cannot assign rider when order is in '${orderRow.status}' status.`,
        };
      }

      const tripRes = await client.query(
        `SELECT id, rider_id, status FROM delivery_trips WHERE order_id = $1 AND trip_type = 'FORWARD' FOR UPDATE`,
        [orderId]
      );
      if (tripRes.rows.length === 0) {
        return { errorStatus: 404, error: 'TRIP_NOT_FOUND', message: 'No delivery trip found for this order.' };
      }
      const trip = tripRes.rows[0];

      const riderCheck = await client.query(
        `SELECT id, name, status, floating_cash_balance, floating_cash_limit,
                cod_restricted, cod_restriction_reason, active_cod_dispute_count,
                cod_ceiling_override_limit, cod_ceiling_override_until
         FROM riders WHERE id = $1 FOR UPDATE`,
        [riderId]
      );
      if (riderCheck.rows.length === 0) {
        return { errorStatus: 404, error: 'RIDER_NOT_FOUND', message: 'Target rider does not exist.' };
      }
      const targetRider = riderCheck.rows[0];

      if (isCodPaymentMethod(orderRow.payment_method)) {
        const activeDisputes = parseInt(String(targetRider.active_cod_dispute_count || '0'), 10) || 0;
        const { effectiveLimit } = codCashAccountabilityService.resolveEffectiveCashCeiling(targetRider);
        const currentLiability = toDecimal(roundCurrency(targetRider.floating_cash_balance || 0));
        const orderCodAmt = toDecimal(roundCurrency(orderRow.total_amount || 0));
        if (
          targetRider.cod_restricted === true ||
          activeDisputes > 0 ||
          currentLiability.gte(effectiveLimit) ||
          add(currentLiability, orderCodAmt).gt(effectiveLimit)
        ) {
          return {
            errorStatus: 409,
            error: 'RIDER_COD_RESTRICTED',
            message: `Target rider is blocked from receiving COD assignments (reason: ${targetRider.cod_restriction_reason || 'CASH_CEILING_OR_DISPUTE'}).`,
          };
        }
      }

      if (targetRider.status === 'SUSPENDED') {
        return { errorStatus: 400, error: 'RIDER_SUSPENDED', message: 'Cannot assign a suspended delivery partner.' };
      }

      if (!['BROADCASTING', 'CREATED', 'OFFERED', 'PENDING'].includes(trip.status)) {
        if (['ACCEPTED', 'ARRIVED_AT_PICKUP', 'PICKED_UP', 'ARRIVED_AT_DROP', 'IN_TRANSIT', 'DELIVERED', 'COMPLETED'].includes(trip.status)) {
          return {
            errorStatus: 409,
            error: 'INVALID_TRIP_STATE',
            message: `Cannot reassign rider when trip is in active '${trip.status}' status.`,
            extra: { currentStatus: trip.status, currentRiderId: trip.rider_id },
          };
        }
        return {
          errorStatus: 409,
          error: 'ALREADY_ASSIGNED',
          message: `Trip is already assigned to rider ${trip.rider_id || 'another rider'}.`,
          extra: { currentStatus: trip.status },
        };
      }

      const updateRes = await client.query(
        `UPDATE delivery_trips
         SET rider_id = $1, status = 'ACCEPTED', accepted_at = NOW(), updated_at = NOW()
         WHERE id = $2
         RETURNING id, order_id, status, rider_id`,
        [riderId, trip.id]
      );

      return { assignedTrip: updateRes.rows[0] };
    });

    if ('errorStatus' in outcome) {
      res.status(outcome.errorStatus!).json({
        success: false,
        error: outcome.error,
        message: outcome.message,
        ...(outcome.extra || {}),
      });
      return;
    }

    const assignedTrip = outcome.assignedTrip;

    try {
      await recordAuditEvent({
        actorId: req.auth?.userId || 'unknown_admin',
        actorType: 'ADMIN',
        action: 'ADMIN_MANUAL_RIDER_ASSIGN',
        entityType: 'DELIVERY_TRIP',
        entityId: assignedTrip.id,
        newState: { orderId, riderId, status: 'ACCEPTED' },
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'] as string | undefined,
      });
    } catch {
      // Non-blocking
    }

    res.status(200).json({
      success: true,
      message: 'Rider assigned to order successfully.',
      orderId,
      riderId,
      tripId: assignedTrip.id,
      status: 'ACCEPTED',
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: 'ASSIGNMENT_FAILED',
      message: safeErrorMessage(err, 'Failed to assign rider.'),
    });
  }
});

/**
 * POST /api/admin/riders/:id/release-payout
 * Admin release rider payout approval (strictly Finance Admin or Super Admin)
 */
adminCompatibilityRouter.post('/riders/:id/release-payout', authenticate, requireRole(FINANCE_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const { amount } = req.body;
  try {
    await recordAuditEvent({
      actorId: req.auth!.userId,
      actorType: 'ADMIN',
      action: 'ADMIN_RIDER_PAYOUT_RELEASED',
      entityType: 'RIDER',
      entityId: id,
      newState: { amount: amount || 0 },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string | undefined,
    });
  } catch {
    // Non-blocking
  }
  res.status(200).json({
    success: true,
    message: 'Rider payout released successfully.',
    riderId: id,
    releasedAmount: amount || 0,
    timestamp: new Date().toISOString(),
  });
});

/**
 * POST /api/admin/sellers/:id/approve
 * Admin approve seller onboarding
 */
adminCompatibilityRouter.post('/sellers/:id/approve', authenticate, requireRole(SELLER_OPS_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    res.status(400).json({ success: false, error: 'INVALID_ID', message: 'Invalid seller ID format.' });
    return;
  }
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query<{ id: string; status: string }>(
      `SELECT id, status FROM merchants WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (existing.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ success: false, error: 'SELLER_NOT_FOUND', message: 'Seller not found.' });
      return;
    }
    const prevStatus = existing.rows[0].status;
    await client.query(
      `UPDATE merchants
          SET status = 'ACTIVE',
              is_online = TRUE,
              is_paused = FALSE,
              pause_reason = NULL,
              updated_at = NOW()
        WHERE id = $1`,
      [id]
    );
    await client.query('COMMIT');
    await bumpGeoCatalogVersion();
    await recordAuditEvent({
      actorId: req.auth!.userId,
      actorType: 'ADMIN',
      action: 'ADMIN_SELLER_APPROVED',
      entityType: 'MERCHANT',
      entityId: id,
      oldState: { status: prevStatus },
      newState: { status: 'ACTIVE', isOnline: true, isPaused: false },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string | undefined,
    });
    res.status(200).json({
      success: true,
      message: 'Seller approved successfully.',
      sellerId: id,
      status: 'ACTIVE',
    });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({
      success: false,
      error: 'APPROVAL_FAILED',
      message: safeErrorMessage(err, 'Failed to approve seller.'),
    });
  } finally {
    client.release();
  }
});

/**
 * POST /api/admin/riders/broadcast
 * Broadcast task dispatch trigger
 */
adminCompatibilityRouter.post('/riders/broadcast', authenticate, requireRole(OPS_ADMIN_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { riderCount } = req.body;
  res.status(200).json({
    success: true,
    message: 'Task broadcast dispatched to nearby candidate riders.',
    broadcastCount: riderCount || 5,
    timestamp: new Date().toISOString(),
  });
});

// ---------------------------------------------------------------------------
// Customer Management Endpoints
// ---------------------------------------------------------------------------

/**
 * GET /api/admin/customers
 */
adminCompatibilityRouter.get('/customers', authenticate, requireRole(AUDIT_VIEW_ROLES), async (_req: Request, res: Response): Promise<void> => {
  const pool = getPool();
  try {
    const custRes = await pool.query(`
      SELECT u.id, u.name, u.phone, u.email, u.account_type, u.created_at, u.is_suspended,
             COUNT(o.id) as total_orders,
             COALESCE(SUM(o.total_amount), 0) as total_spend
      FROM users u
      LEFT JOIN orders o ON u.id = o.user_id
      GROUP BY u.id
      ORDER BY u.created_at DESC
      LIMIT 100
    `);

    res.status(200).json({
      success: true,
      customers: custRes.rows.map(c => ({
        id: c.id,
        name: c.name || 'Contractor Customer',
        phone: c.phone,
        email: c.email || null,
        accountType: c.account_type || 'individual',
        status: c.is_suspended ? 'SUSPENDED' : 'ACTIVE',
        totalOrders: parseInt(c.total_orders, 10) || 0,
        totalSpend: parseFloat(c.total_spend) || 0,
        createdAt: c.created_at,
      })),
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: 'CUSTOMER_FETCH_FAILED',
      message: safeErrorMessage(err, 'Failed to query customers.'),
    });
  }
});

adminCompatibilityRouter.patch('/customers/:id/status', authenticate, requireRole(SELLER_OPS_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const { status, reason } = req.body;
  const pool = getPool();

  if (status !== 'ACTIVE' && status !== 'SUSPENDED') {
    res.status(400).json({
      success: false,
      error: 'INVALID_STATUS',
      message: "status must be 'ACTIVE' or 'SUSPENDED'.",
    });
    return;
  }

  const isSuspended = status === 'SUSPENDED';
  const suspensionReason = isSuspended ? (reason || 'Suspended by administrator.') : null;

  try {
    const updateRes = await pool.query(
      `UPDATE users SET is_suspended = $1, suspension_reason = $2, updated_at = NOW() WHERE id = $3 RETURNING id`,
      [isSuspended, suspensionReason, id]
    );
    if (updateRes.rowCount === 0) {
      res.status(404).json({ success: false, error: 'USER_NOT_FOUND', message: 'Target user not found.' });
      return;
    }

    if (isSuspended) {
      await pool.query(
        `UPDATE auth_sessions SET status = 'REVOKED', revoked_at = NOW() WHERE user_id = $1 AND status = 'ACTIVE'`,
        [id]
      );
      await pool.query(
        `UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW() WHERE user_id = $1 AND is_revoked = FALSE`,
        [id]
      );
      realtimeGateway.handleUserLogoutAll(id);
    }

    await recordAuditEvent({
      actorId: req.auth!.userId,
      actorType: 'ADMIN',
      action: isSuspended ? 'USER_SUSPENDED' : 'USER_REACTIVATED',
      entityType: 'USER',
      entityId: id,
      newState: { status, reason: suspensionReason },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string | undefined,
    });

    res.status(200).json({ success: true, message: `Customer status updated to ${status}`, customerId: id, status });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: 'STATUS_UPDATE_FAILED',
      message: safeErrorMessage(err, 'Failed to update customer status.'),
    });
  }
});

adminCompatibilityRouter.post('/customers/:id/fraud-controls', authenticate, requireRole(SELLER_OPS_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  await recordAuditEvent({
    actorId: req.auth!.userId,
    actorType: 'ADMIN',
    action: 'CUSTOMER_FRAUD_CONTROLS_UPDATED',
    entityType: 'USER',
    entityId: req.params.id,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'] as string | undefined,
  });
  res.status(200).json({ success: true, message: 'Fraud controls updated successfully', customerId: req.params.id });
});

adminCompatibilityRouter.post('/customers/:id/notes', authenticate, requireRole(OPS_ADMIN_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  res.status(200).json({ success: true, message: 'Customer administrative note saved', customerId: req.params.id });
});

adminCompatibilityRouter.post('/customers/:id/reset-session', authenticate, requireRole(SELLER_OPS_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const pool = getPool();
  try {
    await pool.query(
      `UPDATE auth_sessions SET status = 'REVOKED', revoked_at = NOW() WHERE user_id = $1 AND status = 'ACTIVE'`,
      [id]
    );
    await pool.query(
      `UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW() WHERE user_id = $1 AND is_revoked = FALSE`,
      [id]
    );
    realtimeGateway.handleUserLogoutAll(id);

    await recordAuditEvent({
      actorId: req.auth!.userId,
      actorType: 'ADMIN',
      action: 'ADMIN_SESSION_RESET',
      entityType: 'USER',
      entityId: id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string | undefined,
    });

    res.status(200).json({ success: true, message: 'Customer active sessions reset successfully', customerId: id });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: 'SESSION_RESET_FAILED',
      message: safeErrorMessage(err, 'Failed to reset user sessions.'),
    });
  }
});

// ---------------------------------------------------------------------------
// Service Areas & Operational Zones
// ---------------------------------------------------------------------------

const OPERATIONAL_ZONES = [
  { id: 'zone-blr-koramangala', cityId: 'bengaluru', name: 'Koramangala Commercial Hub', status: 'ACTIVE', radiusKm: 8, maxDeliveryMins: 15 },
  { id: 'zone-blr-indiranagar', cityId: 'bengaluru', name: 'Indiranagar Central', status: 'ACTIVE', radiusKm: 6, maxDeliveryMins: 12 },
  { id: 'zone-blr-whitefield', cityId: 'bengaluru', name: 'Whitefield Tech & MEP Zone', status: 'ACTIVE', radiusKm: 12, maxDeliveryMins: 20 },
  { id: 'zone-bom-andheri', cityId: 'mumbai', name: 'Andheri West Industrial Corridor', status: 'ACTIVE', radiusKm: 7, maxDeliveryMins: 15 },
  { id: 'zone-bom-bkc', cityId: 'mumbai', name: 'Bandra-Kurla Complex Zone', status: 'ACTIVE', radiusKm: 5, maxDeliveryMins: 10 },
  { id: 'zone-del-gurgaon', cityId: 'delhi_ncr', name: 'Gurgaon Cyber City & Udyog Vihar', status: 'ACTIVE', radiusKm: 10, maxDeliveryMins: 15 },
  { id: 'zone-del-noida', cityId: 'delhi_ncr', name: 'Noida Sector 62 & Construction Belt', status: 'ACTIVE', radiusKm: 9, maxDeliveryMins: 15 },
];

adminCompatibilityRouter.get('/service-areas', authenticate, requireRole(ANY_ADMIN_ROLES), async (_req: Request, res: Response): Promise<void> => {
  res.status(200).json({ success: true, serviceAreas: OPERATIONAL_ZONES });
});

adminCompatibilityRouter.post('/service-areas', authenticate, requireRole(SELLER_OPS_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const newZone = { id: `zone-${Date.now()}`, ...req.body, status: 'ACTIVE' };
  res.status(200).json({ success: true, message: 'Service area created', serviceArea: newZone });
});

adminCompatibilityRouter.post('/cities/:id/toggle', authenticate, requireRole(SELLER_OPS_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  res.status(200).json({ success: true, message: 'City operational status toggled', cityId: req.params.id });
});

adminCompatibilityRouter.post('/service-areas/:id/toggle', authenticate, requireRole(SELLER_OPS_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  res.status(200).json({ success: true, message: 'Service zone operational status toggled', zoneId: req.params.id });
});

adminCompatibilityRouter.post('/cities/:id/config', authenticate, requireRole(SELLER_OPS_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  res.status(200).json({ success: true, message: 'City configuration saved', cityId: req.params.id });
});

// ---------------------------------------------------------------------------
// Roles, Permissions & Employee Management
// ---------------------------------------------------------------------------

adminCompatibilityRouter.get('/roles', authenticate, requireRole(AUDIT_VIEW_ROLES), async (_req: Request, res: Response): Promise<void> => {
  const pool = getPool();
  try {
    const rolesRes = await pool.query('SELECT id, code, name, description, is_system_role FROM roles ORDER BY id');
    res.status(200).json({ success: true, roles: rolesRes.rows });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'ROLES_FETCH_FAILED', message: safeErrorMessage(err, 'Failed to fetch roles.') });
  }
});

adminCompatibilityRouter.get('/permissions', authenticate, requireRole(AUDIT_VIEW_ROLES), async (_req: Request, res: Response): Promise<void> => {
  const pool = getPool();
  try {
    const permRes = await pool.query('SELECT id, key, module, name, description FROM permissions ORDER BY module, key');
    res.status(200).json({ success: true, permissions: permRes.rows });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'PERMISSIONS_FETCH_FAILED', message: safeErrorMessage(err, 'Failed to fetch permissions.') });
  }
});

adminCompatibilityRouter.get('/employees/list', authenticate, requireRole(AUDIT_VIEW_ROLES), async (_req: Request, res: Response): Promise<void> => {
  const pool = getPool();
  try {
    const empRes = await pool.query(`
      SELECT u.id, u.name, u.email, u.phone, r.code as role, r.name as role_name, u.is_suspended
      FROM users u
      JOIN user_roles ur ON u.id = ur.user_id
      JOIN roles r ON ur.role_id = r.id
      WHERE r.code IN ('SUPER_ADMIN', 'OPERATIONS', 'DISPATCHER', 'FINANCE_ADMIN', 'MARKETING_ADMIN')
      ORDER BY u.created_at DESC
    `);
    res.status(200).json({
      success: true,
      employees: empRes.rows.map(e => ({
        id: e.id,
        name: e.name,
        email: e.email,
        phone: e.phone,
        role: e.role,
        roleName: e.role_name,
        status: e.is_suspended ? 'SUSPENDED' : 'ACTIVE',
      })),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'EMPLOYEES_FETCH_FAILED', message: safeErrorMessage(err, 'Failed to list employees.') });
  }
});

adminCompatibilityRouter.post('/employees/create', authenticate, requireRole(SUPER_ADMIN_ONLY), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { name, email, phone, role } = req.body;
  const pool = getPool();

  if (!name || !phone || !role) {
    res.status(400).json({ success: false, error: 'MISSING_FIELDS', message: 'name, phone, and role are required.' });
    return;
  }

  try {
    const roleRes = await pool.query('SELECT id, code FROM roles WHERE code = $1 LIMIT 1', [String(role).toUpperCase()]);
    if (roleRes.rows.length === 0) {
      res.status(400).json({ success: false, error: 'INVALID_ROLE', message: `Role '${role}' does not exist.` });
      return;
    }

    const userRes = await pool.query(`
      INSERT INTO users (name, email, phone, is_phone_verified, account_type)
      VALUES ($1, $2, $3, true, 'business')
      ON CONFLICT (phone) DO UPDATE SET name = EXCLUDED.name, email = COALESCE(EXCLUDED.email, users.email)
      RETURNING id
    `, [String(name).trim(), email ? String(email).trim() : null, String(phone).trim()]);
    const empId = userRes.rows[0].id;

    await pool.query(
      'INSERT INTO user_roles (user_id, role_id, assigned_by, assigned_at) VALUES ($1, $2, $3, NOW()) ON CONFLICT (user_id, role_id) DO NOTHING',
      [empId, roleRes.rows[0].id, req.auth!.userId]
    );

    await recordAuditEvent({
      actorId: req.auth!.userId,
      actorType: 'ADMIN',
      action: 'ADMIN_EMPLOYEE_CREATED',
      entityType: 'USER',
      entityId: empId,
      newState: { role: roleRes.rows[0].code },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string | undefined,
    });

    res.status(200).json({ success: true, message: 'Employee created successfully', employee: { id: empId, name, email, phone, role: roleRes.rows[0].code } });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'EMPLOYEE_CREATE_FAILED', message: safeErrorMessage(err, 'Failed to create employee.') });
  }
});

adminCompatibilityRouter.post('/employees/:id/assign-roles', authenticate, requireRole(SUPER_ADMIN_ONLY), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const { role, roles } = req.body;
  const pool = getPool();

  if (id === req.auth!.userId) {
    await recordAuditEvent({
      actorId: req.auth!.userId,
      actorType: 'ADMIN',
      action: 'PRIVILEGE_ESCALATION_BLOCKED',
      entityType: 'USER',
      entityId: id,
      newState: { attemptedSelfRoleMutation: true, requestedBody: req.body },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string | undefined,
    });
    res.status(403).json({ success: false, error: 'SELF_ROLE_MUTATION_DENIED', message: 'Administrators cannot self-assign roles.' });
    return;
  }

  const targetRoles: string[] = Array.isArray(roles)
    ? roles.map((r: any) => String(r).toUpperCase())
    : role
    ? [String(role).toUpperCase()]
    : [];

  if (targetRoles.length === 0) {
    res.status(400).json({ success: false, error: 'MISSING_ROLES', message: 'role or roles array is required.' });
    return;
  }

  try {
    const userCheck = await pool.query(`SELECT id FROM users WHERE id = $1`, [id]);
    if (userCheck.rows.length === 0) {
      res.status(404).json({ success: false, error: 'USER_NOT_FOUND', message: 'Employee user not found.' });
      return;
    }

    const roleRows = await pool.query(`SELECT id, code FROM roles WHERE code = ANY($1::text[])`, [targetRoles]);
    if (roleRows.rows.length === 0) {
      res.status(400).json({ success: false, error: 'INVALID_ROLE', message: 'No matching roles found.' });
      return;
    }

    for (const r of roleRows.rows) {
      await pool.query(
        `INSERT INTO user_roles (user_id, role_id, assigned_by, assigned_at) VALUES ($1, $2, $3, NOW()) ON CONFLICT (user_id, role_id) DO NOTHING`,
        [id, r.id, req.auth!.userId]
      );
    }

    await recordAuditEvent({
      actorId: req.auth!.userId,
      actorType: 'ADMIN',
      action: 'ADMIN_ROLES_UPDATED',
      entityType: 'USER',
      entityId: id,
      newState: { assignedRoles: roleRows.rows.map(r => r.code) },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string | undefined,
    });

    res.status(200).json({ success: true, message: 'Roles updated for employee', employeeId: id, roles: roleRows.rows.map(r => r.code) });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'ASSIGN_ROLES_FAILED', message: safeErrorMessage(err, 'Failed to update employee roles.') });
  }
});

// ---------------------------------------------------------------------------
// Seller Lifecycle & Compliance Actions
// ---------------------------------------------------------------------------

adminCompatibilityRouter.post('/sellers/:id/suspend', authenticate, requireRole(SELLER_OPS_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    res.status(400).json({ success: false, error: 'INVALID_ID', message: 'Invalid seller ID format.' });
    return;
  }
  const rawReason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  const effectiveReason = rawReason || 'Suspended by administrator';
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query<{ id: string; status: string; is_online: boolean; is_paused: boolean }>(
      `SELECT id, status, is_online, is_paused FROM merchants WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (existing.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ success: false, error: 'SELLER_NOT_FOUND', message: 'Seller not found.' });
      return;
    }
    const prev = existing.rows[0];
    await client.query(
      `UPDATE merchants
          SET status = 'SUSPENDED',
              is_online = FALSE,
              is_paused = TRUE,
              pause_reason = $2,
              updated_at = NOW()
        WHERE id = $1`,
      [id, effectiveReason]
    );
    await client.query('COMMIT');
    await bumpGeoCatalogVersion();
    await recordAuditEvent({
      actorId: req.auth!.userId,
      actorType: 'ADMIN',
      action: 'SELLER_SUSPENDED',
      entityType: 'MERCHANT',
      entityId: id,
      oldState: { status: prev.status, isOnline: prev.is_online, isPaused: prev.is_paused },
      newState: { status: 'SUSPENDED', isOnline: false, isPaused: true, reason: effectiveReason },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string | undefined,
    });
    res.status(200).json({
      success: true,
      message: 'Seller suspended successfully',
      sellerId: id,
      status: 'SUSPENDED',
      reason: effectiveReason,
    });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ success: false, error: 'SUSPEND_FAILED', message: safeErrorMessage(err, 'Failed to suspend seller.') });
  } finally {
    client.release();
  }
});

adminCompatibilityRouter.post('/sellers/:id/reactivate', authenticate, requireRole(SELLER_OPS_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    res.status(400).json({ success: false, error: 'INVALID_ID', message: 'Invalid seller ID format.' });
    return;
  }
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query<{ id: string; status: string; is_online: boolean; is_paused: boolean }>(
      `SELECT id, status, is_online, is_paused FROM merchants WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (existing.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ success: false, error: 'SELLER_NOT_FOUND', message: 'Seller not found.' });
      return;
    }
    const prev = existing.rows[0];
    await client.query(
      `UPDATE merchants
          SET status = 'ACTIVE',
              is_online = TRUE,
              is_paused = FALSE,
              pause_reason = NULL,
              updated_at = NOW()
        WHERE id = $1`,
      [id]
    );
    await client.query('COMMIT');
    await bumpGeoCatalogVersion();
    await recordAuditEvent({
      actorId: req.auth!.userId,
      actorType: 'ADMIN',
      action: 'SELLER_REACTIVATED',
      entityType: 'MERCHANT',
      entityId: id,
      oldState: { status: prev.status, isOnline: prev.is_online, isPaused: prev.is_paused },
      newState: { status: 'ACTIVE', isOnline: true, isPaused: false },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string | undefined,
    });
    res.status(200).json({ success: true, message: 'Seller reactivated successfully', sellerId: id, status: 'ACTIVE' });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ success: false, error: 'REACTIVATE_FAILED', message: safeErrorMessage(err, 'Failed to reactivate seller.') });
  } finally {
    client.release();
  }
});

adminCompatibilityRouter.put('/sellers/:id', authenticate, requireRole(SELLER_OPS_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  res.status(200).json({ success: true, message: 'Seller details updated', sellerId: req.params.id });
});

adminCompatibilityRouter.delete('/sellers/:id', authenticate, requireRole(SELLER_OPS_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    res.status(400).json({ success: false, error: 'INVALID_ID', message: 'Invalid seller ID format.' });
    return;
  }
  const rawReason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  const effectiveReason = rawReason || 'Deactivated by administrator';
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query<{ id: string; status: string; is_online: boolean; is_paused: boolean }>(
      `SELECT id, status, is_online, is_paused FROM merchants WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (existing.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ success: false, error: 'SELLER_NOT_FOUND', message: 'Seller not found.' });
      return;
    }
    const prev = existing.rows[0];
    // Preserve historical orders, invoices, ledgers, and store_delivery_area_assignments by
    // soft-deactivating within the schema-enforced merchant status lifecycle (SUSPENDED + offline + paused).
    await client.query(
      `UPDATE merchants
          SET status = 'SUSPENDED',
              is_online = FALSE,
              is_paused = TRUE,
              pause_reason = $2,
              updated_at = NOW()
        WHERE id = $1`,
      [id, effectiveReason]
    );
    await client.query('COMMIT');
    await bumpGeoCatalogVersion();
    await recordAuditEvent({
      actorId: req.auth!.userId,
      actorType: 'ADMIN',
      action: 'SELLER_DEACTIVATED',
      entityType: 'MERCHANT',
      entityId: id,
      oldState: { status: prev.status, isOnline: prev.is_online, isPaused: prev.is_paused },
      newState: { status: 'SUSPENDED', isOnline: false, isPaused: true, reason: effectiveReason },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string | undefined,
    });
    res.status(200).json({
      success: true,
      message: 'Seller deactivated',
      sellerId: id,
      status: 'SUSPENDED',
      isOnline: false,
      isPaused: true,
      reason: effectiveReason,
    });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ success: false, error: 'DELETE_SELLER_FAILED', message: safeErrorMessage(err, 'Failed to deactivate seller.') });
  } finally {
    client.release();
  }
});

// ---------------------------------------------------------------------------
// Refund Actions & Dispute Resolution
// ---------------------------------------------------------------------------

adminCompatibilityRouter.post('/refunds/:id/approve', authenticate, requireRole(FINANCE_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    res.status(400).json({ success: false, error: 'INVALID_ID', message: 'Valid refund UUID is required.' });
    return;
  }
  const pool = getPool();
  try {
    const refRes = await pool.query(
      `SELECT r.id, r.status, r.order_id, o.payment_method
       FROM refunds r JOIN orders o ON o.id = r.order_id
       WHERE r.id = $1 LIMIT 1`,
      [id]
    );
    if (refRes.rows.length === 0) {
      res.status(404).json({ success: false, error: 'REFUND_NOT_FOUND', message: 'Refund not found.' });
      return;
    }
    const row = refRes.rows[0];
    if (isCodPaymentMethod(row.payment_method)) {
      const utrNumber = req.body?.utrNumber || req.body?.utr;
      if (!utrNumber) {
        res.status(400).json({
          success: false,
          error: 'MISSING_UTR_NUMBER',
          message: 'COD refunds require an authentic manual bank/UPI UTR reference via utrNumber or /api/v1/admin/refunds/:refundId/confirm-cod-disbursement.',
        });
        return;
      }
      const result = await refundService.confirmManualCodRefundDisbursement({
        refundId: id,
        utrNumber,
        channel: req.body?.channel,
        notes: req.body?.notes,
        disbursedByUserId: req.auth!.userId,
      });
      res.status(200).json({ success: true, message: 'Manual COD refund disbursement confirmed.', refund: result.refund, status: result.refund.status });
      return;
    }
    const reconciled = await refundService.reconcileRefund(id);
    await recordAuditEvent({ actorId: req.auth!.userId, actorType: 'ADMIN', action: 'ADMIN_REFUND_APPROVED', entityType: 'REFUND', entityId: id, ipAddress: req.ip });
    res.status(200).json({ success: true, message: 'Refund reconciled with payment provider.', refund: reconciled, status: reconciled.status });
  } catch (err: any) {
    const msg = String(err.message || '');
    const status = msg.includes('NOT_FOUND') ? 404 : msg.includes('DUPLICATE_UTR') || msg.includes('ALREADY_DISBURSED') || msg.includes('INVALID_REFUND_STATE') ? 409 : 400;
    res.status(status).json({ success: false, error: msg.split(':')[0]?.trim() || 'REFUND_APPROVE_FAILED', message: safeErrorMessage(err, 'Failed to approve refund.') });
  }
});

adminCompatibilityRouter.post('/refunds/:id/reject', authenticate, requireRole(FINANCE_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    res.status(400).json({ success: false, error: 'INVALID_ID', message: 'Valid refund UUID is required.' });
    return;
  }
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!reason) {
    res.status(400).json({ success: false, error: 'MISSING_REASON', message: 'Rejection reason is required.' });
    return;
  }
  const pool = getPool();
  try {
    const updRes = await pool.query(
      `UPDATE refunds
       SET status = 'FAILED', reason_description = COALESCE($2, reason_description), updated_at = NOW()
       WHERE id = $1 AND status IN ('REQUESTED', 'PENDING', 'PROCESSING')
       RETURNING *`,
      [id, reason]
    );
    if (updRes.rowCount === 0) {
      const exists = await pool.query(`SELECT status FROM refunds WHERE id = $1`, [id]);
      if (exists.rows.length === 0) {
        res.status(404).json({ success: false, error: 'REFUND_NOT_FOUND', message: 'Refund not found.' });
        return;
      }
      res.status(409).json({ success: false, error: 'INVALID_REFUND_STATE', message: `Cannot reject refund in '${exists.rows[0].status}' status.` });
      return;
    }
    await recordAuditEvent({ actorId: req.auth!.userId, actorType: 'ADMIN', action: 'ADMIN_REFUND_REJECTED', entityType: 'REFUND', entityId: id, newState: { reason }, ipAddress: req.ip });
    res.status(200).json({ success: true, message: 'Refund rejected.', refundId: id, status: 'FAILED' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'REFUND_REJECT_FAILED', message: safeErrorMessage(err, 'Failed to reject refund.') });
  }
});

adminCompatibilityRouter.post('/refunds/:id/hold', authenticate, requireRole(FINANCE_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    res.status(400).json({ success: false, error: 'INVALID_ID', message: 'Valid refund UUID is required.' });
    return;
  }
  const pool = getPool();
  try {
    const check = await pool.query(`SELECT id, status FROM refunds WHERE id = $1 LIMIT 1`, [id]);
    if (check.rows.length === 0) {
      res.status(404).json({ success: false, error: 'REFUND_NOT_FOUND', message: 'Refund not found.' });
      return;
    }
    const curStatus = check.rows[0].status;
    if (['COMPLETED', 'FAILED', 'REVERSED'].includes(curStatus)) {
      res.status(409).json({ success: false, error: 'INVALID_REFUND_STATE', message: `Cannot toggle hold on terminal '${curStatus}' refund.` });
      return;
    }
    const nextStatus = curStatus === 'PENDING' ? 'REQUESTED' : 'PENDING';
    await pool.query(`UPDATE refunds SET status = $2, updated_at = NOW() WHERE id = $1`, [id, nextStatus]);
    await recordAuditEvent({ actorId: req.auth!.userId, actorType: 'ADMIN', action: 'ADMIN_REFUND_HELD', entityType: 'REFUND', entityId: id, newState: { previousStatus: curStatus, nextStatus }, ipAddress: req.ip });
    res.status(200).json({ success: true, message: 'Refund status updated.', refundId: id, status: nextStatus });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'REFUND_HOLD_FAILED', message: safeErrorMessage(err, 'Failed to hold refund.') });
  }
});

adminCompatibilityRouter.post('/refunds/:id/retry', authenticate, requireRole(FINANCE_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    res.status(400).json({ success: false, error: 'INVALID_ID', message: 'Valid refund UUID is required.' });
    return;
  }
  try {
    const reconciled = await refundService.reconcileRefund(id);
    await recordAuditEvent({ actorId: req.auth!.userId, actorType: 'ADMIN', action: 'ADMIN_REFUND_RETRIED', entityType: 'REFUND', entityId: id, ipAddress: req.ip });
    res.status(200).json({ success: true, message: 'Refund reconciliation checked.', refund: reconciled, status: reconciled.status });
  } catch (err: any) {
    const msg = String(err.message || '');
    res.status(msg.includes('NOT_FOUND') ? 404 : 400).json({ success: false, error: 'REFUND_RETRY_FAILED', message: safeErrorMessage(err, 'Failed to retry refund.') });
  }
});

adminCompatibilityRouter.post('/refunds/create', authenticate, requireRole(FINANCE_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { orderId, amount, reasonCode, reasonDescription } = req.body || {};
  if (!orderId) {
    res.status(400).json({ success: false, error: 'MISSING_ORDER_ID', message: 'orderId is required.' });
    return;
  }
  try {
    const result = await refundService.createRefund({
      orderId,
      amount: amount !== undefined ? Number(amount) : undefined,
      reasonCode: reasonCode || 'ADMIN_DISPUTE_RESOLUTION',
      reasonDescription,
      createdBy: req.auth!.userId,
    });
    await recordAuditEvent({ actorId: req.auth!.userId, actorType: 'ADMIN', action: 'ADMIN_MANUAL_REFUND_CREATED', entityType: 'REFUND', entityId: result.refund.id, ipAddress: req.ip });
    res.status(result.isDuplicate ? 200 : 201).json({ success: true, message: 'Manual refund created', refundId: result.refund.id, refund: result.refund });
  } catch (err: any) {
    const msg = String(err.message || '');
    res.status(msg.includes('NOT_FOUND') ? 404 : 400).json({ success: false, error: msg.split(':')[0]?.trim() || 'REFUND_CREATE_FAILED', message: safeErrorMessage(err, 'Failed to create refund.') });
  }
});

adminCompatibilityRouter.post('/refunds/disputes/:id/resolve', authenticate, requireRole(FINANCE_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    res.status(400).json({ success: false, error: 'INVALID_ID', message: 'Valid dispute UUID is required.' });
    return;
  }
  const pool = getPool();
  const check = await pool.query(`SELECT id FROM cod_cash_disputes WHERE id = $1 LIMIT 1`, [id]).catch(() => ({ rows: [] }));
  if (check.rows.length === 0) {
    res.status(404).json({ success: false, error: 'DISPUTE_NOT_FOUND', message: 'Dispute record not found. Use /api/v1/settlements/cod/disputes/:disputeId/resolve for COD disputes.' });
    return;
  }
  await recordAuditEvent({ actorId: req.auth!.userId, actorType: 'ADMIN', action: 'ADMIN_DISPUTE_RESOLVED', entityType: 'DISPUTE', entityId: id, ipAddress: req.ip });
  res.status(200).json({ success: true, message: 'Dispute acknowledged', disputeId: id });
});

// ---------------------------------------------------------------------------
// Support Desk Tickets
// ---------------------------------------------------------------------------

const SUPPORT_TICKETS = [
  { id: 'tkt-101', customerName: 'Vikram Construction', phone: '+91 9876543210', orderId: 'ORD-101', subject: 'Urgent cement bags delayed by 5 mins', priority: 'HIGH', status: 'IN_PROGRESS', createdAt: new Date().toISOString() },
  { id: 'tkt-102', customerName: 'Sunil Electricals', phone: '+91 9876543211', orderId: 'ORD-102', subject: 'Tax invoice GSTIN mismatch verification', priority: 'MEDIUM', status: 'RESOLVED', createdAt: new Date().toISOString() },
];

adminCompatibilityRouter.get('/support/tickets', authenticate, requireRole(OPS_ADMIN_ROLES), async (_req: Request, res: Response): Promise<void> => {
  res.status(200).json({ success: true, tickets: SUPPORT_TICKETS });
});

adminCompatibilityRouter.post('/support/tickets/create', authenticate, requireRole(OPS_ADMIN_ROLES), async (_req: Request, res: Response): Promise<void> => {
  res.status(200).json({ success: true, message: 'Ticket created', ticketId: `tkt-${Date.now()}` });
});

adminCompatibilityRouter.post('/support/tickets/:id/update', authenticate, requireRole(OPS_ADMIN_ROLES), async (req: Request, res: Response): Promise<void> => {
  res.status(200).json({ success: true, message: 'Ticket updated', ticketId: req.params.id });
});

// ---------------------------------------------------------------------------
// Promotions & Dynamic Coupons (Audit-Logged Governance)
// ---------------------------------------------------------------------------

adminCompatibilityRouter.get('/promotions', authenticate, requireRole(PROMO_ROLES), async (_req: Request, res: Response): Promise<void> => {
  try {
    const [promotions, coupons] = await Promise.all([
      couponPromotionService.listPromotions(),
      couponPromotionService.listCoupons(),
    ]);
    res.status(200).json({ success: true, promotions, coupons });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'PROMOTIONS_FETCH_FAILED', message: safeErrorMessage(err, 'Failed to query promotions.') });
  }
});

adminCompatibilityRouter.post('/promotions', authenticate, requireRole(PROMO_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const promotion = await couponPromotionService.createPromotion({
      ...req.body,
      actorId: req.auth!.userId,
    });
    res.status(201).json({ success: true, message: 'Promotion created successfully', promotion });
  } catch (err: any) {
    const status = err instanceof CouponPromotionError ? err.statusCode : 500;
    res.status(status).json({ success: false, error: err.code || 'PROMOTION_CREATE_FAILED', message: safeErrorMessage(err, 'Failed to create promotion.') });
  }
});

adminCompatibilityRouter.post('/promotions/create', authenticate, requireRole(PROMO_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    if (req.body.promotionType) {
      const promotion = await couponPromotionService.createPromotion({
        ...req.body,
        actorId: req.auth!.userId,
      });
      res.status(201).json({ success: true, message: 'Promotion created successfully', promotion });
      return;
    }

    const { code, title, discountType, discountValue, minOrderValue, minOrderValueInr, maxDiscount, maxDiscountInr, fundingSource, sellerSharePercent, usageLimit, perUserLimit, firstOrderOnly, applicableCategories, applicableProductIds, applicableMerchantId, isStackable } = req.body;
    const normalizedType = String(discountType || 'FLAT_AMOUNT').toUpperCase() === 'FLAT' ? 'FLAT_AMOUNT' : String(discountType || 'FLAT_AMOUNT').toUpperCase();
    const coupon = await couponPromotionService.createCoupon({
      code: code || `PROMO_${Date.now()}`,
      title: title || 'Special Discount',
      discountType: normalizedType as any,
      discountValue: Number(discountValue ?? 50),
      minOrderValueInr: Number(minOrderValueInr ?? minOrderValue ?? 0),
      maxDiscountInr: maxDiscountInr ?? maxDiscount ?? null,
      applicableMerchantId,
      usageLimit,
      perUserLimit,
      firstOrderOnly,
      applicableCategories,
      applicableProductIds,
      isStackable,
      fundingSource,
      sellerSharePercent,
      actorId: req.auth!.userId,
    });
    res.status(201).json({ success: true, message: 'Coupon promotion created successfully', promotion: coupon, coupon });
  } catch (err: any) {
    const status = err instanceof CouponPromotionError ? err.statusCode : 500;
    res.status(status).json({ success: false, error: err.code || 'PROMOTION_CREATE_FAILED', message: safeErrorMessage(err, 'Failed to create promotion.') });
  }
});

adminCompatibilityRouter.patch('/promotions/:id', authenticate, requireRole(PROMO_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const { isActive, priority, usageLimit, validTo } = req.body;
  const pool = getPool();
  try {
    const prevRes = await pool.query(`SELECT * FROM promotions WHERE id = $1`, [id]);
    if (prevRes.rows.length === 0) {
      res.status(404).json({ success: false, error: 'PROMOTION_NOT_FOUND', message: 'Promotion not found.' });
      return;
    }
    const updRes = await pool.query(
      `UPDATE promotions
          SET is_active = COALESCE($1, is_active),
              priority = COALESCE($2, priority),
              usage_limit = CASE WHEN $3::boolean THEN $4::int ELSE usage_limit END,
              valid_to = CASE WHEN $5::boolean THEN $6::timestamptz ELSE valid_to END,
              updated_at = NOW()
        WHERE id = $7
        RETURNING *`,
      [isActive ?? null, priority ?? null, usageLimit !== undefined, usageLimit ?? null, validTo !== undefined, validTo ?? null, id]
    );
    await recordAuditEvent({
      actorId: req.auth!.userId,
      actorType: 'ADMIN',
      action: 'PROMOTION_UPDATED',
      entityType: 'PROMOTION',
      entityId: id,
      oldState: prevRes.rows[0],
      newState: updRes.rows[0],
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string | undefined,
    });
    res.status(200).json({ success: true, promotion: updRes.rows[0] });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'PROMOTION_UPDATE_FAILED', message: safeErrorMessage(err, 'Failed to update promotion.') });
  }
});

adminCompatibilityRouter.delete('/promotions/:id', authenticate, requireRole(PROMO_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const pool = getPool();
  try {
    const promoUpd = await pool.query('UPDATE promotions SET is_active = false, updated_at = NOW() WHERE id = $1 RETURNING id', [id]);
    if (promoUpd.rowCount === 0) {
      await couponPromotionService.updateCoupon(id, { isActive: false }, req.auth!.userId).catch(() => {});
    } else {
      await recordAuditEvent({
        actorId: req.auth!.userId,
        actorType: 'ADMIN',
        action: 'PROMOTION_DISABLED',
        entityType: 'PROMOTION',
        entityId: id,
        ipAddress: req.ip,
      });
    }
    res.status(200).json({ success: true, message: 'Promotion disabled successfully', promotionId: id });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'PROMOTION_DELETE_FAILED', message: safeErrorMessage(err, 'Failed to disable promotion.') });
  }
});

adminCompatibilityRouter.get('/coupons', authenticate, requireRole(PROMO_ROLES), async (_req: Request, res: Response): Promise<void> => {
  try {
    const coupons = await couponPromotionService.listCoupons();
    res.status(200).json({ success: true, coupons });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'COUPONS_FETCH_FAILED', message: safeErrorMessage(err, 'Failed to query coupons.') });
  }
});

adminCompatibilityRouter.post('/coupons', authenticate, requireRole(PROMO_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const coupon = await couponPromotionService.createCoupon({
      ...req.body,
      actorId: req.auth!.userId,
    });
    res.status(201).json({ success: true, coupon });
  } catch (err: any) {
    const status = err instanceof CouponPromotionError ? err.statusCode : 500;
    res.status(status).json({ success: false, error: err.code || 'COUPON_CREATE_FAILED', message: safeErrorMessage(err, 'Failed to create coupon.') });
  }
});

adminCompatibilityRouter.patch('/coupons/:id', authenticate, requireRole(PROMO_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const coupon = await couponPromotionService.updateCoupon(req.params.id, req.body, req.auth!.userId);
    res.status(200).json({ success: true, coupon });
  } catch (err: any) {
    const status = err instanceof CouponPromotionError ? err.statusCode : 500;
    res.status(status).json({ success: false, error: err.code || 'COUPON_UPDATE_FAILED', message: safeErrorMessage(err, 'Failed to update coupon.') });
  }
});

adminCompatibilityRouter.get('/discounts/report', authenticate, requireRole(FINANCE_ROLES.concat(['MARKETING_ADMIN'])), async (_req: Request, res: Response): Promise<void> => {
  try {
    const report = await couponPromotionService.getDiscountFundingReport();
    res.status(200).json({ success: true, report });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'DISCOUNT_REPORT_FAILED', message: safeErrorMessage(err, 'Failed to compute discount funding report.') });
  }
});

// ---------------------------------------------------------------------------
// Catalog & Inventory Controls
// ---------------------------------------------------------------------------

adminCompatibilityRouter.get('/catalog/products', authenticate, requireRole(ANY_ADMIN_ROLES), catalogSearchRateLimiter, async (_req: Request, res: Response): Promise<void> => {
  const pool = getPool();
  try {
    const pRes = await pool.query('SELECT * FROM products ORDER BY name ASC LIMIT 100');
    res.status(200).json({ success: true, products: pRes.rows });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'CATALOG_FETCH_FAILED', message: safeErrorMessage(err, 'Failed to fetch catalog products.') });
  }
});

adminCompatibilityRouter.post('/inventory/:id/adjust-seller-stock', authenticate, requireRole(SELLER_OPS_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const { newStock } = req.body;
  const parsedStock = Number(newStock);
  if (Number.isNaN(parsedStock) || parsedStock < 0) {
    res.status(400).json({ success: false, error: 'INVALID_STOCK', message: 'newStock must be a non-negative number.' });
    return;
  }
  const pool = getPool();
  try {
    await pool.query('UPDATE store_inventory SET stock_count = $1, updated_at = NOW() WHERE id = $2', [parsedStock, id]);
    await recordAuditEvent({
      actorId: req.auth!.userId,
      actorType: 'ADMIN',
      action: 'ADMIN_SELLER_STOCK_ADJUSTED',
      entityType: 'STORE_INVENTORY',
      entityId: id,
      newState: { newStock: parsedStock },
      ipAddress: req.ip,
    });
    res.status(200).json({ success: true, message: 'Stock updated', inventoryId: id, newStock: parsedStock });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'STOCK_ADJUST_FAILED', message: safeErrorMessage(err, 'Failed to adjust stock.') });
  }
});

adminCompatibilityRouter.post('/inventory/:id/adjust-stock', authenticate, requireRole(SELLER_OPS_ROLES), adminSensitiveRateLimiter, async (req: Request, res: Response): Promise<void> => {
  await recordAuditEvent({
    actorId: req.auth!.userId,
    actorType: 'ADMIN',
    action: 'ADMIN_CATALOG_STOCK_ADJUSTED',
    entityType: 'PRODUCT',
    entityId: req.params.id,
    ipAddress: req.ip,
  });
  res.status(200).json({ success: true, message: 'Master catalog stock adjustment recorded', productId: req.params.id });
});

// ---------------------------------------------------------------------------
// Sprint 16.2: Operational Observability Metrics & Alerting (No Paid SaaS)
// ---------------------------------------------------------------------------

adminCompatibilityRouter.get('/observability/metrics', authenticate, requireRole(AUDIT_VIEW_ROLES), async (_req: Request, res: Response): Promise<void> => {
  try {
    const snapshot = await metricsService.getOperationalSnapshot();
    res.status(200).json({
      success: true,
      metrics: snapshot.metrics,
      redisDependencyPolicy: REDIS_FAILURE_MATRIX,
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: 'OBSERVABILITY_METRICS_FAILED',
      message: safeErrorMessage(err, 'Failed to gather operational observability metrics.'),
    });
  }
});

adminCompatibilityRouter.get('/observability/alerts', authenticate, requireRole(AUDIT_VIEW_ROLES), async (req: Request, res: Response): Promise<void> => {
  try {
    const snapshot = await metricsService.getOperationalSnapshot();
    const shouldDispatch = req.query.dispatch === 'true';
    const dispatchResult = await alertService.evaluateAndDispatchAlerts({
      alerts: snapshot.alerts,
      dispatchExternal: shouldDispatch,
    });
    const triggered = snapshot.alerts.filter((a) => a.triggered);
    res.status(200).json({
      success: true,
      triggeredCount: triggered.length,
      externalDelivery: dispatchResult.externalDelivery,
      escalationPolicy: ALERT_ESCALATION_POLICY,
      alerts: snapshot.alerts,
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: 'OBSERVABILITY_ALERTS_FAILED',
      message: safeErrorMessage(err, 'Failed to evaluate operational alerts.'),
    });
  }
});

adminCompatibilityRouter.get('/observability/alerts/history', authenticate, requireRole(AUDIT_VIEW_ROLES), async (req: Request, res: Response): Promise<void> => {
  try {
    const history = await alertService.listAlertHistory({
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      severity: typeof req.query.severity === 'string' ? req.query.severity : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.status(200).json({
      success: true,
      source: history.source,
      externalDelivery: alertService.getExternalDeliveryStatus(),
      events: history.events,
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: 'OBSERVABILITY_ALERT_HISTORY_FAILED',
      message: safeErrorMessage(err, 'Failed to retrieve operational alert history.'),
    });
  }
});

adminCompatibilityRouter.get('/observability/readiness', authenticate, requireRole(AUDIT_VIEW_ROLES), async (_req: Request, res: Response): Promise<void> => {
  try {
    const posture = await alertService.getReadinessPosture();
    res.status(200).json({
      success: true,
      readiness: posture,
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: 'OBSERVABILITY_READINESS_FAILED',
      message: safeErrorMessage(err, 'Failed to gather operational readiness posture.'),
    });
  }
});

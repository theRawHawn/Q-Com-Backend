process.env.NODE_ENV = 'test';

import { testMigrations } from './migrations.test.js';
import { testSeeds } from './seeds.test.js';
import { testConstraints } from './constraints.test.js';
import { testMiddleware } from './middleware.test.js';
import { testRedisCache } from './redis-cache.test.js';
import { testAppHealth } from './app-health.test.js';
import { testJwtSecurity } from './jwt-security.test.js';
import { testAuthAndRbac } from './auth-rbac.test.js';
import { testIdorAndResourceOwnership } from './idor-resource.test.js';
import { testPricingAndTaxEngine } from './pricing-tax.test.js';
import { testBusinessModelRequirements } from './business-model.test.js';
import { runSprint4MigrationTests } from './sprint4-migration.test.js';
import { runSprint5DispatchTests } from './sprint5-dispatch.test.js';
import { runSprint6PaymentsTests } from './sprint6-payments.test.js';
import { runSprint7SettlementsTests } from './sprint7-settlements.test.js';
import { runSprint8RealtimeNotificationsTests } from './sprint8-realtime-notifications.test.js';
import { runSprint9ReturnsCancellationsTests } from './sprint9-returns-cancellations.test.js';
import { runSprint91ResilienceTests } from './sprint9-1-bloom-resilience.test.js';
import { runSprint91RemediationTests } from './sprint9-1-remediation.test.js';
import { runSprint92SubscriberCacheResilienceTests } from './sprint9-2-subscriber-cache-resilience.test.js';
import { testAuthRemediation } from './auth-remediation.test.js';
import { runSprint10DecouplingTests } from './sprint10-1a-decoupling.test.js';
import { runSprint10CRecoveryAndWebhookTests } from './sprint10-1c-recovery-webhooks.test.js';
import { runSprint11_5RemediationTests } from './sprint11-5-inventory-remediation.test.js';
import { runSprint11_6RemediationTests } from './sprint11-6-payment-inventory-remediation.test.js';
import { runSprint11_7SelectiveReservationsAndStockAlertsTests } from './sprint11-7-selective-reservations-and-stock-alerts.test.js';
import { runSprint11_8ConcurrencyAndIntegrityTests } from './sprint11-8-concurrency-and-integrity.test.js';
import { runSprint12PaymentProviderAgnosticTests } from './sprint12-payment-provider-agnostic.test.js';
import { runSprint12_5RecoveryConcurrencyAndProviderNeutralityTests } from './sprint12-5-recovery-concurrency-and-provider-neutrality.test.js';
import { runSprint13CrossPanelIntegrationTests } from './sprint13-cross-panel-integration.test.js';
import { runSprint13_1ProductionSecurityAndRecoveryTests } from './sprint13-1-production-security-and-recovery.test.js';
import { runSprint14StagingValidationTests } from './sprint14-staging-validation.test.js';
import { runFourAppCompatibilityTests } from './four-app-compatibility.test.js';
import { runSprint14_1RealPostgreSql16Tests } from './sprint14-1-real-postgresql16.test.js';
import { runSprint14_2WorkflowClosureTests } from './sprint14-2-workflow-closure.test.js';
import { runSprint14_3StagingReleaseCandidateTests } from './sprint14-3-staging-release-candidate.test.js';
import { runSprint14_4AuthIdorSecurityGateTests } from './sprint14-4-auth-idor-security-gate.test.js';
import { runSprint14_5PaymentIdempotencyTests } from './sprint14-5-payment-idempotency-and-integrity.test.js';
import { runSprint14_6ScalabilityAndMultiInstanceTests } from './sprint14-6-scalability-and-multi-instance.test.js';
import { runSprint14_7AuthenticationSecurityTests } from './sprint14-7-authentication-and-credential-security.test.js';
import { runSprint15_1PaymentIdempotencyAndIntegrityTests } from './sprint15-1-payment-idempotency-and-integrity.test.js';
import { runSprint15_1_1PaymentIntegrityVerificationTests } from './sprint15-1-1-payment-integrity-verification.test.js';
import { runSprint15_2RealPostgresqlPaymentIntegrityTests } from './sprint15-1-2-real-postgresql-payment-integrity.test.js';
import { runSprint15_3PaymentIntegrityClosureTests } from './sprint15-1-3-payment-integrity-closure.test.js';
import { runSprint15_4GitRecoveryAndReconciliationClosureTests } from './sprint15-1-4-git-recovery-and-reconciliation-closure.test.js';
import { runSprint15_6RealPostgresqlAndConcurrencyTests } from './sprint15-1-6-real-postgresql-and-concurrency.test.js';
import { runSprint15_7IndependentPaymentIntegrityVerificationTests } from './sprint15-1-7-independent-payment-integrity-verification.test.js';
import { runSprint15_8BuildFailureAndRefundIntegrityTests } from './sprint15-1-8-build-failure-and-refund-integrity.test.js';
import { runSprint15_2CapacityConcurrencyAndResilienceTests } from './sprint15-2-capacity-concurrency-and-resilience.test.js';
import { runSprint15_2_1ConcurrencyAuthorizationAndResilienceTests } from './sprint15-2-1-concurrency-authorization-and-resilience.test.js';
import { runSprint15_2_2RealDatabaseConcurrencyAndSyncTests } from './sprint15-2-2-real-database-concurrency-and-sync.test.js';
import { runSprint15_2_3RealPg16Redis7InfrastructureTests } from './sprint15-2-3-real-pg16-redis7-infrastructure.test.js';
import { runSprint15_2_4InventoryAndFinancialIntegrityTests } from './sprint15-2-4-inventory-lifecycle-and-financial-integrity.test.js';
import { runSprint15_2_5GitSyncAndFinancialIntegrityTests } from './sprint15-2-5-git-sync-and-financial-integrity-closure.test.js';
import { runSprint15_4SecurityAndAccessControlHardeningTests } from './sprint15-4-security-and-access-control-hardening.test.js';
import { runSprint15_5FinancialLedgerSettlementIntegrityTests } from './sprint15-5-financial-ledger-settlement-integrity.test.js';
import { runSprint15_7TransactionCodReverseTripIntegrityTests } from './sprint15-7-transaction-cod-reverse-trip-integrity.test.js';
import { runSprint15_8GatewayAgnosticPaymentInfrastructureTests } from './sprint15-8-gateway-agnostic-payment-infrastructure.test.js';
import { runSprint15_9CodCashAccountabilityTests } from './sprint15-9-cod-cash-accountability.test.js';
import { runSprint16_0PricingGstCouponsPromotionsTests } from './sprint16-0-pricing-gst-coupons-promotions.test.js';
import { runSprint16_1IndependentFinancialIntegrityTests } from './sprint16-1-independent-financial-integrity.test.js';
import { runSprint16_2ProductionSecurityAndResilienceTests } from './sprint16-2-production-security-and-resilience.test.js';
import { runSprint16_3ProductionReadinessTests } from './sprint16-3-production-readiness-and-alerting.test.js';
import { runSprint16_4CloudStagingDrVerificationTests } from './sprint16-4-cloud-staging-dr-verification.test.js';
import { runSprint16_5GeographicServiceabilityTests } from './sprint16-5-geographic-serviceability.test.js';
import { runSprint16_6GeographicIntegrityAuditTests } from './sprint16-6-geographic-integrity-audit.test.js';
import { runSprint16_7CodOnlyPilotAuditTests } from './sprint16-7-cod-only-pilot-audit.test.js';
import { verifyRedisExactVersion } from '../scripts/verify-redis-version.js';

async function runAllTests() {
  console.log('===========================================================');
  console.log('  QCOM Unified Backend Engine — Automated Test Suite (Sprint 1–16.7)');
  console.log('===========================================================');
  const start = Date.now();
  try {
    // Enforce exact Redis 7.0.15 preflight check before running integration suites
    await verifyRedisExactVersion();

    // Sprint 1 Test Suites
    await testMigrations();
    await testSeeds();
    await testConstraints();
    await testMiddleware();
    await testRedisCache();
    await testAppHealth();

    // Sprint 2 Test Suites
    await testJwtSecurity();
    await testAuthAndRbac();
    await testIdorAndResourceOwnership();
    await testAuthRemediation();

    // Sprint 3 Test Suites
    await testPricingAndTaxEngine();

    // Final Business Model Verification (Section 40 Requirements)
    await testBusinessModelRequirements();

    // Sprint 4 Consolidated Domain Migration Tests
    await runSprint4MigrationTests();

    // Sprint 5 Dispatch & Rider Assignment Tests
    await runSprint5DispatchTests();

    // Sprint 6 Payments & Payment Webhooks Tests
    await runSprint6PaymentsTests();

    // Sprint 7 Marketplace Settlement, Seller Payouts & Rider Earnings Tests
    await runSprint7SettlementsTests();

    // Sprint 8 Realtime WebSockets, Transactional Outbox & Rich Push Notifications Tests
    await runSprint8RealtimeNotificationsTests();

    // Sprint 9 Returns, Cancellations, Refunds & Reverse Logistics Tests
    await runSprint9ReturnsCancellationsTests();

    // Sprint 9.1 Database Overload Protection, Bloom Filter & Resilience Tests
    await runSprint91ResilienceTests();

    // Sprint 9.1 Remediation, Multi-Instance Synchronization & Critical Invariant Tests
    await runSprint91RemediationTests();

    // Sprint 9.2 Redis Subscriber, Stampede Protection & Cache Resilience Tests
    await runSprint92SubscriberCacheResilienceTests();

    // Sprint 10.1A Financial Transaction Decoupling & Concurrency Remediation Tests
    await runSprint10DecouplingTests();

    // Sprint 10.1C Durable Financial Recovery & Webhook Ingestion Tests
    await runSprint10CRecoveryAndWebhookTests();

    // Sprint 11.5 Critical Inventory Remediation Tests
    await runSprint11_5RemediationTests();

    // Sprint 11.6.1 Critical Payment-Inventory Remediation Tests
    await runSprint11_6RemediationTests();

    // Sprint 11.7 Selective Stock Reservation & Seller Stock Alert Tests
    await runSprint11_7SelectiveReservationsAndStockAlertsTests();

    // Sprint 11.8 Concurrency Stress Testing & Financial Integrity Verification Tests
    await runSprint11_8ConcurrencyAndIntegrityTests();

    // Sprint 12.0 Payment-Provider-Agnostic Architecture Tests
    await runSprint12PaymentProviderAgnosticTests();

    // Sprint 12.5 Recovery Worker Concurrency & Provider-Neutral Configuration Tests
    await runSprint12_5RecoveryConcurrencyAndProviderNeutralityTests();

    // Sprint 13.0 Cross-Panel Backend Integration & Workflow Integrity Tests
    await runSprint13CrossPanelIntegrationTests();

    // Sprint 13.1 Production Security, Concurrency & Failure-Recovery Tests
    await runSprint13_1ProductionSecurityAndRecoveryTests();

    // Sprint 14.0 Staging Environment, Real PostgreSQL 16 Validation & Release Readiness Tests
    await runSprint14StagingValidationTests();

    // Four-Application Backend Compatibility Verification Tests
    await runFourAppCompatibilityTests();

    // Sprint 14.1 Real PostgreSQL 16 Validation & Concurrency Tests
    await runSprint14_1RealPostgreSql16Tests();

    // Sprint 14.2 Backend Feature Completeness & Cross-App Workflow Closure Tests
    await runSprint14_2WorkflowClosureTests();
    // Sprint 14.3 Four-Application Staging Integration & Release Candidate Tests
    await runSprint14_3StagingReleaseCandidateTests();
    // Sprint 14.4 Authentication, IDOR & Browser Security Gate Tests
    await runSprint14_4AuthIdorSecurityGateTests();
    // Sprint 14.5 Payment Idempotency & Financial Integrity Tests
    await runSprint14_5PaymentIdempotencyTests();
    // Sprint 14.6 Scalability, Multi-Instance Safety & Performance Baseline Tests
    await runSprint14_6ScalabilityAndMultiInstanceTests();
    // Sprint 14.7 Authentication, Password Hashing & Credential Security Tests
    await runSprint14_7AuthenticationSecurityTests();
    // Sprint 15.1 Payment Idempotency, Duplicate Webhooks & Financial Integrity Tests
    await runSprint15_1PaymentIdempotencyAndIntegrityTests();
    // Sprint 15.1.1 Payment Integrity Verification, Concurrency & Recovery Tests
    await runSprint15_1_1PaymentIntegrityVerificationTests();
    // Sprint 15.1.2 Real PostgreSQL Payment Integrity & Concurrency Verification Tests
    await runSprint15_2RealPostgresqlPaymentIntegrityTests();
    // Sprint 15.1.3 Payment Integrity Closure, Concurrency & Recovery Tests
    await runSprint15_3PaymentIntegrityClosureTests();
    // Sprint 15.1.4 Git Recovery, Idempotency Reclamation & Reconciliation Closure Tests
    await runSprint15_4GitRecoveryAndReconciliationClosureTests();
    // Sprint 15.1.6 Real PostgreSQL 16 Verification & Payment Concurrency Tests
    await runSprint15_6RealPostgresqlAndConcurrencyTests();
    // Sprint 15.1.7 Independent Payment Integrity Verification & Failure-Injection Tests
    await runSprint15_7IndependentPaymentIntegrityVerificationTests();
    // Sprint 15.1.8 Build Failure Resolution & Refund Integrity Regression Tests
    await runSprint15_8BuildFailureAndRefundIntegrityTests();
    // Sprint 15.2 Capacity, Concurrency & Operational Resilience Tests
    await runSprint15_2CapacityConcurrencyAndResilienceTests();
    // Sprint 15.2.1 Concurrency, Authorization & Resilience Verification Tests
    await runSprint15_2_1ConcurrencyAuthorizationAndResilienceTests();
    // Sprint 15.2.2 Real Database Concurrency Verification & Repository Synchronization Tests
    await runSprint15_2_2RealDatabaseConcurrencyAndSyncTests();
    // Sprint 15.2.3 Real PostgreSQL 16 & Redis 7 Integration Testing Infrastructure
    await runSprint15_2_3RealPg16Redis7InfrastructureTests();
    // Sprint 15.2.4 CI Execution, Inventory Lifecycle & Financial Integrity Verification Tests
    await runSprint15_2_4InventoryAndFinancialIntegrityTests();
    // Sprint 15.2.5 GitHub Synchronization & Final Financial Integrity Closure Tests
    await runSprint15_2_5GitSyncAndFinancialIntegrityTests();

    // Sprint 15.4 Production-Grade Security & Access-Control Hardening Tests
    await runSprint15_4SecurityAndAccessControlHardeningTests();

    // Sprint 15.5 Financial Ledger & Settlement Integrity Tests
    await runSprint15_5FinancialLedgerSettlementIntegrityTests();

    // Sprint 15.7 Transaction, COD, Reverse-Trip & GPS Integrity Tests
    await runSprint15_7TransactionCodReverseTripIntegrityTests();

    // Sprint 15.8 Gateway-Agnostic Payment Infrastructure & Integrity Tests
    await runSprint15_8GatewayAgnosticPaymentInfrastructureTests();

    // Sprint 15.9 COD Cash Accountability, Remittance & Reconciliation Integrity Tests
    await runSprint15_9CodCashAccountabilityTests();

    // Sprint 16.0 Pricing, GST, Coupons, Discounts & Promotion Financial Integrity Tests
    await runSprint16_0PricingGstCouponsPromotionsTests();

    // Sprint 16.1 Independent Financial Integrity Verification & Remediation Gate Tests
    await runSprint16_1IndependentFinancialIntegrityTests();

    // Sprint 16.2 Production Security, Privilege Isolation, DPDP, Observability & Resilience Tests
    await runSprint16_2ProductionSecurityAndResilienceTests();

    // Sprint 16.3 Production Infrastructure Readiness, Zod v4 Remediation & External Alerting Tests
    await runSprint16_3ProductionReadinessTests();

    // Sprint 16.4 Cloud Staging, Container, TLS, Alerting & Disaster Recovery Tests
    await runSprint16_4CloudStagingDrVerificationTests();

    // Sprint 16.5 Geographic Serviceability, Geofencing & Delivery Zone Architecture Tests
    await runSprint16_5GeographicServiceabilityTests();

    // Sprint 16.6 Independent Geographic Integrity & Remediation Verification Tests
    await runSprint16_6GeographicIntegrityAuditTests();

    // Sprint 16.7 End-to-End COD-Only Pilot Readiness & Operational Safety Gate Tests
    await runSprint16_7CodOnlyPilotAuditTests();

    const duration = ((Date.now() - start) / 1000).toFixed(2);
    console.log('\n===========================================================');
    console.log(`✓ ALL TESTS & FOUR-APPLICATION COMPATIBILITY PASSED in ${duration}s!`);
    console.log('===========================================================\n');
    process.exit(0);
  } catch (err: any) {
    console.error('\n❌ TEST SUITE FAILED:');
    console.error(err.stack || err.message);
    process.exit(1);
  }
}

runAllTests();

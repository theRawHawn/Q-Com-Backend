-- Migration 036: Sprint 16.6 — Geographic Performance Indexes & Integrity Verification
-- Forward-only migration compatible with PostgreSQL 16 + PostGIS and pg-mem unit test adapter.

-- Index active_boundary_version_id on delivery_areas so PostgreSQL 16's normal query planner
-- can perform an Index Scan join from GiST ST_Covers matches in geographic_boundary_versions
-- back to delivery_areas without requiring SET LOCAL enable_seqscan = off.
CREATE INDEX IF NOT EXISTS idx_delivery_areas_active_boundary
    ON delivery_areas(active_boundary_version_id);

-- Cover active store_delivery_area_assignments lookup and FOR SHARE locking by delivery_area_id
CREATE INDEX IF NOT EXISTS idx_sdaa_delivery_area_active
    ON store_delivery_area_assignments(delivery_area_id, status, priority_rank, merchant_id);

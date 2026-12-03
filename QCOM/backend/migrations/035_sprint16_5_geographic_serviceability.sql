-- Migration 035: Sprint 16.5 — Geographic Serviceability, PostGIS Geofencing & Delivery Zone Architecture
-- Forward-only migration compatible with PostgreSQL 16 + PostGIS and pg-mem unit test adapter.
-- Note: Zero real cities/polygons/store assignments are seeded or activated in production schema migrations.

-- ============================================================================
-- 1. Operational Cities (Level 1 Hierarchy)
-- ============================================================================
CREATE TABLE IF NOT EXISTS cities (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code VARCHAR(30) UNIQUE NOT NULL,
    name VARCHAR(120) NOT NULL,
    state VARCHAR(100) NOT NULL,
    state_code VARCHAR(10) NOT NULL REFERENCES indian_states(code),
    country_code VARCHAR(8) NOT NULL DEFAULT 'IN',
    timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
    status VARCHAR(24) NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT', 'ACTIVE', 'SUSPENDED', 'INACTIVE')),
    suspension_reason TEXT,
    default_sla_minutes INT NOT NULL DEFAULT 20
        CHECK (default_sla_minutes > 0 AND default_sla_minutes <= 240),
    max_delivery_distance_meters INT NOT NULL DEFAULT 15000
        CHECK (max_delivery_distance_meters > 0 AND max_delivery_distance_meters <= 100000),
    operating_hours JSONB NOT NULL DEFAULT '{"alwaysOpen":true,"start":"06:00","end":"23:00","timezone":"Asia/Kolkata"}'::jsonb,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    version INT NOT NULL DEFAULT 1 CHECK (version >= 1),
    activated_at TIMESTAMPTZ,
    suspended_at TIMESTAMPTZ,
    deactivated_at TIMESTAMPTZ,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cities_status ON cities(status);
CREATE INDEX IF NOT EXISTS idx_cities_state_code ON cities(state_code);

-- ============================================================================
-- 2. Operational Zones (Level 2 Hierarchy within a City)
-- ============================================================================
CREATE TABLE IF NOT EXISTS operational_zones (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    city_id UUID NOT NULL REFERENCES cities(id) ON DELETE RESTRICT,
    code VARCHAR(50) NOT NULL,
    name VARCHAR(150) NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT', 'ACTIVE', 'SUSPENDED', 'INACTIVE')),
    suspension_reason TEXT,
    priority INT NOT NULL DEFAULT 100 CHECK (priority >= 1 AND priority <= 10000),
    default_sla_minutes INT
        CHECK (default_sla_minutes IS NULL OR (default_sla_minutes > 0 AND default_sla_minutes <= 240)),
    operating_hours JSONB NOT NULL DEFAULT '{}'::jsonb,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    version INT NOT NULL DEFAULT 1 CHECK (version >= 1),
    activated_at TIMESTAMPTZ,
    suspended_at TIMESTAMPTZ,
    deactivated_at TIMESTAMPTZ,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_operational_zone_city_code UNIQUE (city_id, code)
);

CREATE INDEX IF NOT EXISTS idx_operational_zones_city_status
    ON operational_zones(city_id, status);

-- ============================================================================
-- 3. Delivery Areas (Level 3 Exact Serviceable Boundary Unit)
-- ============================================================================
CREATE TABLE IF NOT EXISTS delivery_areas (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    city_id UUID NOT NULL REFERENCES cities(id) ON DELETE RESTRICT,
    zone_id UUID NOT NULL REFERENCES operational_zones(id) ON DELETE RESTRICT,
    code VARCHAR(64) NOT NULL,
    name VARCHAR(150) NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT', 'ACTIVE', 'SUSPENDED', 'INACTIVE')),
    suspension_reason TEXT,
    priority INT NOT NULL DEFAULT 100 CHECK (priority >= 1 AND priority <= 10000),
    allow_overlap BOOLEAN NOT NULL DEFAULT FALSE,
    active_boundary_version_id UUID,
    max_concurrent_orders INT
        CHECK (max_concurrent_orders IS NULL OR max_concurrent_orders >= 0),
    max_orders_per_window INT
        CHECK (max_orders_per_window IS NULL OR max_orders_per_window >= 0),
    window_minutes INT NOT NULL DEFAULT 60
        CHECK (window_minutes >= 1 AND window_minutes <= 1440),
    base_sla_minutes INT NOT NULL DEFAULT 20
        CHECK (base_sla_minutes > 0 AND base_sla_minutes <= 240),
    operating_hours JSONB NOT NULL DEFAULT '{}'::jsonb,
    bbox_min_lat NUMERIC(10,7),
    bbox_min_lng NUMERIC(10,7),
    bbox_max_lat NUMERIC(10,7),
    bbox_max_lng NUMERIC(10,7),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    version INT NOT NULL DEFAULT 1 CHECK (version >= 1),
    activated_at TIMESTAMPTZ,
    suspended_at TIMESTAMPTZ,
    deactivated_at TIMESTAMPTZ,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_delivery_area_city_code UNIQUE (city_id, code)
);

CREATE INDEX IF NOT EXISTS idx_delivery_areas_city_status
    ON delivery_areas(city_id, status);
CREATE INDEX IF NOT EXISTS idx_delivery_areas_zone_status
    ON delivery_areas(zone_id, status);
CREATE INDEX IF NOT EXISTS idx_delivery_areas_bbox
    ON delivery_areas(status, bbox_min_lat, bbox_max_lat, bbox_min_lng, bbox_max_lng);

-- ============================================================================
-- 4. Immutable Versioned Boundary Snapshots (Polygon / MultiPolygon, SRID 4326)
-- ============================================================================
CREATE TABLE IF NOT EXISTS geographic_boundary_versions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    delivery_area_id UUID NOT NULL REFERENCES delivery_areas(id) ON DELETE RESTRICT,
    version_number INT NOT NULL CHECK (version_number >= 1),
    geometry_type VARCHAR(24) NOT NULL CHECK (geometry_type IN ('Polygon', 'MultiPolygon')),
    geojson JSONB NOT NULL,
    geojson_sha256 VARCHAR(64) NOT NULL,
    bbox_min_lng NUMERIC(10,7) NOT NULL,
    bbox_min_lat NUMERIC(10,7) NOT NULL,
    bbox_max_lng NUMERIC(10,7) NOT NULL,
    bbox_max_lat NUMERIC(10,7) NOT NULL,
    centroid_lat NUMERIC(10,7) NOT NULL,
    centroid_lng NUMERIC(10,7) NOT NULL,
    vertex_count INT NOT NULL CHECK (vertex_count >= 4),
    polygon_count INT NOT NULL DEFAULT 1 CHECK (polygon_count >= 1),
    hole_count INT NOT NULL DEFAULT 0 CHECK (hole_count >= 0),
    area_sq_meters DOUBLE PRECISION NOT NULL CHECK (area_sq_meters > 0),
    srid INT NOT NULL DEFAULT 4326 CHECK (srid = 4326),
    is_valid BOOLEAN NOT NULL DEFAULT TRUE,
    validation_notes TEXT,
    correction_applied BOOLEAN NOT NULL DEFAULT FALSE,
    change_reason TEXT,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_boundary_area_version UNIQUE (delivery_area_id, version_number)
);

CREATE INDEX IF NOT EXISTS idx_geo_boundary_versions_area
    ON geographic_boundary_versions(delivery_area_id, version_number DESC);

-- ============================================================================
-- 5. Store / Merchant Assignments per Delivery Area
-- ============================================================================
CREATE TABLE IF NOT EXISTS store_delivery_area_assignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    delivery_area_id UUID NOT NULL REFERENCES delivery_areas(id) ON DELETE RESTRICT,
    merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    store_id UUID REFERENCES merchant_stores(id) ON DELETE CASCADE,
    status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'PAUSED', 'INACTIVE')),
    priority_rank INT NOT NULL DEFAULT 100 CHECK (priority_rank >= 1 AND priority_rank <= 10000),
    max_active_orders_override INT
        CHECK (max_active_orders_override IS NULL OR max_active_orders_override >= 0),
    max_delivery_distance_meters INT
        CHECK (max_delivery_distance_meters IS NULL OR max_delivery_distance_meters > 0),
    eta_adjustment_minutes INT NOT NULL DEFAULT 0,
    assigned_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_store_delivery_area_merchant UNIQUE (delivery_area_id, merchant_id)
);

CREATE INDEX IF NOT EXISTS idx_sdaa_area_status_rank
    ON store_delivery_area_assignments(delivery_area_id, status, priority_rank);
CREATE INDEX IF NOT EXISTS idx_sdaa_merchant_status
    ON store_delivery_area_assignments(merchant_id, status);

-- ============================================================================
-- 6. Immutable Geographic Lifecycle & Serviceability Audit Trail
-- ============================================================================
CREATE TABLE IF NOT EXISTS geographic_audit_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_type VARCHAR(80) NOT NULL,
    entity_type VARCHAR(40) NOT NULL CHECK (
        entity_type IN (
            'CITY',
            'OPERATIONAL_ZONE',
            'DELIVERY_AREA',
            'BOUNDARY_VERSION',
            'STORE_ASSIGNMENT',
            'SERVICEABILITY_CHECK',
            'ORDER_CHECKOUT'
        )
    ),
    entity_id VARCHAR(120) NOT NULL,
    actor_id VARCHAR(120) NOT NULL,
    actor_role VARCHAR(80),
    previous_state JSONB,
    new_state JSONB,
    reason TEXT,
    ip_address VARCHAR(64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_geo_audit_entity
    ON geographic_audit_events(entity_type, entity_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_geo_audit_created
    ON geographic_audit_events(created_at DESC);

-- ============================================================================
-- 7. Saved Addresses, Carts, Pricing Snapshots & Orders Geographic Bindings
-- ============================================================================
ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS resolved_city_id UUID REFERENCES cities(id) ON DELETE SET NULL;
ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS resolved_zone_id UUID REFERENCES operational_zones(id) ON DELETE SET NULL;
ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS resolved_delivery_area_id UUID REFERENCES delivery_areas(id) ON DELETE SET NULL;
ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS resolved_boundary_version_id UUID REFERENCES geographic_boundary_versions(id) ON DELETE SET NULL;
ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS serviceability_status VARCHAR(40) DEFAULT 'UNVERIFIED';
ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS serviceability_checked_at TIMESTAMPTZ;
ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

ALTER TABLE carts ADD COLUMN IF NOT EXISTS delivery_address_id UUID REFERENCES saved_addresses(id) ON DELETE SET NULL;
ALTER TABLE carts ADD COLUMN IF NOT EXISTS delivery_latitude NUMERIC(10,7);
ALTER TABLE carts ADD COLUMN IF NOT EXISTS delivery_longitude NUMERIC(10,7);
ALTER TABLE carts ADD COLUMN IF NOT EXISTS resolved_city_id UUID;
ALTER TABLE carts ADD COLUMN IF NOT EXISTS resolved_zone_id UUID;
ALTER TABLE carts ADD COLUMN IF NOT EXISTS resolved_delivery_area_id UUID;
ALTER TABLE carts ADD COLUMN IF NOT EXISTS resolved_boundary_version_id UUID;
ALTER TABLE carts ADD COLUMN IF NOT EXISTS serviceability_status VARCHAR(40);
ALTER TABLE carts ADD COLUMN IF NOT EXISTS serviceability_checked_at TIMESTAMPTZ;

ALTER TABLE pricing_calculation_snapshots ADD COLUMN IF NOT EXISTS resolved_city_id UUID;
ALTER TABLE pricing_calculation_snapshots ADD COLUMN IF NOT EXISTS resolved_zone_id UUID;
ALTER TABLE pricing_calculation_snapshots ADD COLUMN IF NOT EXISTS resolved_delivery_area_id UUID;
ALTER TABLE pricing_calculation_snapshots ADD COLUMN IF NOT EXISTS resolved_boundary_version_id UUID;
ALTER TABLE pricing_calculation_snapshots ADD COLUMN IF NOT EXISTS serviceability_snapshot JSONB;

ALTER TABLE orders ADD COLUMN IF NOT EXISTS resolved_city_id UUID REFERENCES cities(id) ON DELETE RESTRICT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS resolved_zone_id UUID REFERENCES operational_zones(id) ON DELETE RESTRICT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS resolved_delivery_area_id UUID REFERENCES delivery_areas(id) ON DELETE RESTRICT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS resolved_boundary_version_id UUID REFERENCES geographic_boundary_versions(id) ON DELETE RESTRICT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS store_id UUID REFERENCES merchant_stores(id) ON DELETE SET NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS serviceability_snapshot JSONB;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS serviceability_verified_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_orders_delivery_area_status
    ON orders(resolved_delivery_area_id, status);

-- ============================================================================
-- 8. Real PostgreSQL 16 + PostGIS Spatial Columns, GIST Indexes, Triggers & Privileges
-- (Skipped cleanly in pg-mem stub PL/pgSQL; executed authoritatively on PostgreSQL)
-- ============================================================================
DO $$
DECLARE
    tbl TEXT;
    geo_immutable_tables TEXT[] := ARRAY[
        'geographic_boundary_versions',
        'geographic_audit_events'
    ];
    geo_no_delete_tables TEXT[] := ARRAY[
        'cities',
        'operational_zones',
        'delivery_areas',
        'store_delivery_area_assignments'
    ];
BEGIN
    -- 8a. Ensure PostGIS extension when available in PostgreSQL cluster
    IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'postgis') THEN
        CREATE EXTENSION IF NOT EXISTS "postgis";
    END IF;

    -- 8b. Add PostGIS geometry(MultiPolygon, 4326) & geography columns + GIST indexes
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'postgis') THEN
        ALTER TABLE geographic_boundary_versions
            ADD COLUMN IF NOT EXISTS geom geometry(MultiPolygon, 4326);
        ALTER TABLE geographic_boundary_versions
            ADD COLUMN IF NOT EXISTS geog geography(MultiPolygon, 4326);
        ALTER TABLE geographic_boundary_versions
            ADD COLUMN IF NOT EXISTS centroid_geog geography(Point, 4326);

        CREATE INDEX IF NOT EXISTS idx_geo_boundary_versions_geom_gist
            ON geographic_boundary_versions USING GIST (geom);
        CREATE INDEX IF NOT EXISTS idx_geo_boundary_versions_geog_gist
            ON geographic_boundary_versions USING GIST (geog);

        IF NOT EXISTS (
            SELECT 1 FROM pg_constraint WHERE conname = 'chk_geo_boundary_geom_valid'
        ) THEN
            ALTER TABLE geographic_boundary_versions
                ADD CONSTRAINT chk_geo_boundary_geom_valid
                CHECK (geom IS NULL OR ST_IsValid(geom));
        END IF;

        ALTER TABLE merchants
            ADD COLUMN IF NOT EXISTS geog geography(Point, 4326);
        CREATE INDEX IF NOT EXISTS idx_merchants_geog_gist
            ON merchants USING GIST (geog);
        UPDATE merchants
           SET geog = ST_SetSRID(ST_MakePoint(longitude::double precision, latitude::double precision), 4326)::geography
         WHERE geog IS NULL AND latitude IS NOT NULL AND longitude IS NOT NULL;
    END IF;

    -- 8c. Immutability trigger on geographic_boundary_versions and geographic_audit_events
    CREATE OR REPLACE FUNCTION prevent_geo_history_mutation()
    RETURNS TRIGGER AS $fn$
    BEGIN
        RAISE EXCEPTION 'GEO_HISTORY_IMMUTABLE: UPDATE and DELETE are prohibited on table %', TG_TABLE_NAME;
    END;
    $fn$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS trg_geo_boundary_versions_immutable ON geographic_boundary_versions;
    CREATE TRIGGER trg_geo_boundary_versions_immutable
        BEFORE UPDATE OR DELETE ON geographic_boundary_versions
        FOR EACH ROW EXECUTE FUNCTION prevent_geo_history_mutation();

    DROP TRIGGER IF EXISTS trg_geo_audit_events_immutable ON geographic_audit_events;
    CREATE TRIGGER trg_geo_audit_events_immutable
        BEFORE UPDATE OR DELETE ON geographic_audit_events
        FOR EACH ROW EXECUTE FUNCTION prevent_geo_history_mutation();

    -- 8d. Least-Privilege Grants for qcom_app_runtime & qcom_readonly
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qcom_app_runtime') THEN
        FOREACH tbl IN ARRAY geo_immutable_tables LOOP
            IF to_regclass('public.' || tbl) IS NOT NULL THEN
                EXECUTE format('GRANT SELECT, INSERT ON public.%I TO qcom_app_runtime', tbl);
                EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON public.%I FROM PUBLIC', tbl);
                EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON public.%I FROM qcom_app_runtime', tbl);
            END IF;
        END LOOP;

        FOREACH tbl IN ARRAY geo_no_delete_tables LOOP
            IF to_regclass('public.' || tbl) IS NOT NULL THEN
                EXECUTE format('GRANT SELECT, INSERT, UPDATE ON public.%I TO qcom_app_runtime', tbl);
                EXECUTE format('REVOKE DELETE, TRUNCATE ON public.%I FROM PUBLIC', tbl);
                EXECUTE format('REVOKE DELETE, TRUNCATE ON public.%I FROM qcom_app_runtime', tbl);
            END IF;
        END LOOP;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qcom_readonly') THEN
        FOREACH tbl IN ARRAY (geo_immutable_tables || geo_no_delete_tables) LOOP
            IF to_regclass('public.' || tbl) IS NOT NULL THEN
                EXECUTE format('GRANT SELECT ON public.%I TO qcom_readonly', tbl);
            END IF;
        END LOOP;
    END IF;
END $$;

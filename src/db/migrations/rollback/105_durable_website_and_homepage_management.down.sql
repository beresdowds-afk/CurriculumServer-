-- Rollback for Migration 105: Durable Unified Website & School Homepage Management Engine
DROP TABLE IF EXISTS production.website_media_assets CASCADE;
DROP TABLE IF EXISTS production.website_audit_logs CASCADE;
DROP TABLE IF EXISTS production.website_approvals CASCADE;
DROP TABLE IF EXISTS production.website_versions CASCADE;
DROP TABLE IF EXISTS production.website_configurations CASCADE;

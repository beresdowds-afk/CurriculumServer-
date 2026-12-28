-- Rollback for Migration 106: CS-IAM Durable Universal Identity Governance & Policy Store
DROP TABLE IF EXISTS control_plane.csiam_security_alerts;
DROP TABLE IF EXISTS control_plane.csiam_audit_events;
DROP TABLE IF EXISTS control_plane.csiam_revocation_registry;
DROP TABLE IF EXISTS control_plane.csiam_institutional_custodies;
DROP TABLE IF EXISTS control_plane.csiam_identity_policies;
DROP TABLE IF EXISTS control_plane.csiam_identity_domain_links;
DROP TABLE IF EXISTS control_plane.csiam_universal_identities;

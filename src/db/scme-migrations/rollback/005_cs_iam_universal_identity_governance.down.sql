-- Rollback for SCME Standalone Migration 005: CS-IAM Universal Identity & Access Governance
-- Execute ONLY under explicit change-approval if rolling back before production adoption.

DROP TABLE IF EXISTS control_plane.cs_iam_security_alerts;
DROP TABLE IF EXISTS control_plane.cs_iam_emergency_denies;
DROP TABLE IF EXISTS control_plane.cs_iam_policies;
DROP TABLE IF EXISTS control_plane.cs_iam_domain_links;
DROP TABLE IF EXISTS control_plane.cs_iam_verified_emails;
DROP TABLE IF EXISTS control_plane.cs_iam_identities;

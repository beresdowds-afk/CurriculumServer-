#!/usr/bin/env bash
set -euo pipefail

# Master Textbook Generation Governance System Installer
# Executes provision -> migrate -> seed -> verify in safe, repeatable sequence.
# Zero hardcoded credentials; preserves all existing curriculum, textbook, and policy records.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "======================================================================"
echo " Curriculum Server — Textbook Generation Governance Installer"
echo "======================================================================"

"${SCRIPT_DIR}/textbook-db-provision.sh" "$@"
"${SCRIPT_DIR}/textbook-db-migrate.sh" "$@"
"${SCRIPT_DIR}/textbook-policy-seed.sh" "$@"
"${SCRIPT_DIR}/textbook-db-verify.sh"

echo "======================================================================"
echo " Textbook Generation Governance database setup completed & verified."
echo "======================================================================"

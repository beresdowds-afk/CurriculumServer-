# CFIPRE CF-HR Integration (`F3 cf_hr`)

## 1. Independent School-Owned Provisioning
- `cf_hr` (`F3`, template `curriculum-flow-hr-management@1.0.0`, legacy alias `feat_hr_management`) is independently selectable and provisionable on `app_curriculum_flow`.
- In the `administration` feature suite, `cf_hr` remains strictly optional and is never force-enabled unless explicitly selected.

## 2. Preserved School-Local Architectural Boundaries
Verified programmatically via `verifyCfHrArchitecturalBoundaries()` and enforced by migration `053_curriculum_flow_hr_management_template.sql` + `scripts/provision-cf-hr.sh`:
- **School-Local Database Boundary**: All 25 `production.hr_*` tables enforce PostgreSQL `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`.
- **Zero Central Staff Pool**: No central staff pool, no central applicant registry, and no cross-school employee transfers.
- **Document Isolation**: Employee documents remain scoped to the owning school instance's isolated storage boundary.
- **Immutable Employment History**: Append-only triggers preserve employment history and HR audit logs after resignation or termination.
- **Authentication Separation**: HR users authenticate solely through their school instance's SIRAT (`F0`) foundation and local HR permissions — zero Central IAM authentication dependency and zero CMAG authentication dependency.

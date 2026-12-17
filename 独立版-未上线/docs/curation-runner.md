# Archive curation permission boundary

The currently deployed runner does **not** run unattended. It is ordinary
owner-authenticated Site traffic from a visible page, with no scheduler,
service endpoint, provider credentials, or pasted secrets. A grant can
advance only the named immutable job selection, for up to 3 batches and 5
minutes. Each candidate write and checkpoint checks the live policy/job and
grant; revocation or a governor revision change makes the old grant inert.
An existing checkpoint survives closure; the grant is intentionally omitted
from backups and can neither run on restore nor be used on another Site.
Candidates still require separate human approval before becoming profile facts.

For future unattended operation: use native Sites schedule support only after
the Site can tie a narrowly-scoped writer to a fresh authorized job grant. The
dispatch credential is consumed by Sites and supplies no owner identity or
consent. Do not add a header-to-owner fallback, public privileged route, or a
secret in a schedule prompt. Require independent grant and revocation checks,
positive fresh-runner proof, then read back a disposable, invented fixture
before any actual owner records are processed. Keep all real jobs off by
default until a signed-in owner chooses one and explicitly permits background
work. Use no cloud model or external messaging for this workflow.

The deployed cloud curation dry run only exercises invented, fixed inputs.
The planning function consumes **server-loaded** grant/job records and a
future independent, site-bound application proof adapter; it has no production
proof adapter and no scheduler write route. Request-supplied owner/job datasets
are not accepted by the synthetic endpoint. The in-app "preview next batch"
is available only to a signed-in owner with a preselected job and returns
totals without committing a checkpoint or candidate. The actual Site service
transport was verified separately with the fixed readiness response only.

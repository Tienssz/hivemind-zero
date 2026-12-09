"""Atomic transition for confirmation, cancellation and expiration."""
def take_pending(conn, action_id, status, decided, error=None):
    if status not in ("executing", "cancelled", "expired"):
        raise ValueError("Invalid pending action transition")
    updated = conn.execute(
        "UPDATE action_audit SET status=?, decided_at=?, error=? WHERE id=? AND status='pending'",
        (status, decided, error, action_id),
    )
    if not updated.rowcount:
        raise ValueError("This proposal is no longer pending. Refresh the conversation.")

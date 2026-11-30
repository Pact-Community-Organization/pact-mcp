(namespace "free")

(module iface-impl GOVERNANCE
  @doc "Declarations stay the same between before and after."

  (defcap GOVERNANCE ()
    (enforce-keyset "test-keyset"))

  (defconst FEE:decimal 0.02)

  (defschema account
    @doc "An account, described at greater length than before."
    balance:decimal
    guard:guard)

  (deftable accounts:{account})

  (defun quote:decimal (amount:decimal)
    @doc "Fee for an amount, rounded down to eight places."
    (floor (* amount FEE) 8))

  (defun balance-of:decimal (id:string)
    (at "balance" (read accounts id)))
)

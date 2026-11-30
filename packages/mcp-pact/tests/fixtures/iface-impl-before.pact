(namespace "free")

(module iface-impl GOVERNANCE
  @doc "Declarations stay the same between before and after."

  (defcap GOVERNANCE ()
    (enforce-keyset "test-keyset"))

  (defconst FEE:decimal 0.01)

  (defschema account
    @doc "An account."
    balance:decimal
    guard:guard)

  (deftable accounts:{account})

  (defun quote:decimal (amount:decimal)
    @doc "Fee for an amount."
    (* amount FEE))

  (defun balance-of:decimal (id:string)
    (at "balance" (read accounts id)))
)

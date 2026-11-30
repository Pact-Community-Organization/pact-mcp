(namespace "free")

(module iface-long GOVERNANCE
  (defcap GOVERNANCE ()
    (enforce-keyset "test-keyset"))

  (defun settle:string
    ( order-id:string
      maker-account:string
      taker-account:string
      base-token-amount:decimal
      quote-token-amount:decimal
      maker-fee-rate:decimal
      taker-fee-rate:decimal
      settlement-deadline:time
      referral-account:string
      rounding-precision:decimal )
    @doc "A parameter list longer than any fixed-length prefix of the form."
    order-id)
)

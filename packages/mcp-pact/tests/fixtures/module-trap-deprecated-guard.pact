(namespace "free")

(module module-trap-deprecated-guard GOVERNANCE
  @doc "Deprecated guard constructors."

  (defcap GOVERNANCE ()
    (enforce-keyset "test-keyset"))

  (defun pact-guard:guard () (create-pact-guard "escrow"))
  (defun module-guard:guard () (create-module-guard "vault"))
  (defun fine:guard () (create-capability-guard (GOVERNANCE)))
)

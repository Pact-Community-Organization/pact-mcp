(namespace "free")

(module module-shadow-repl-native GOVERNANCE
  @doc "A parameter named like a REPL-only native: it loads."

  (defcap GOVERNANCE ()
    (enforce-keyset "test-keyset"))

  (defun check:bool (expect:integer actual:integer)
    (= expect actual))

  (defun core:integer (take:integer)
    take)
)

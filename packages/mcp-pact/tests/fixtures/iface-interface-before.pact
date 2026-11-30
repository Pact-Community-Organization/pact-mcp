(namespace "free")

(interface iface-token-api
  @doc "An interface file: declarations with no bodies."

  (defconst MINIMUM:decimal 0.000001)

  (defschema details
    balance:decimal)

  (defcap TRANSFER:bool (sender:string receiver:string amount:decimal)
    @managed amount TRANSFER-mgr)

  (defun TRANSFER-mgr:decimal (managed:decimal requested:decimal))

  (defun transfer:string (sender:string receiver:string amount:decimal)
    @doc "Move tokens.")

  (defun get-balance:decimal (account:string))
)

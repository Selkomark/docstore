declare const brand: unique symbol

/**
 * Whose data a piece of code may touch: one owner of one kind (a user, a team, a tenant…). Code
 * that reads and writes takes an `Owner`, never a bare id, so touching data without saying whose
 * is a type error, and every storage key is built from an id that was checked.
 */
export interface Owner<Kind extends string = string> {
  readonly kind: Kind
  readonly id: string
  readonly [brand]: true
}

/** Ids safe inside a storage key: nothing that could leave the owner's folder. */
export const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/

/**
 * One kind of owner. `folder` names where its data is kept (`users` keeps a user's files under
 * `users/{id}/`); `valid` is what an id must look like, and must never allow `/` or `.`.
 */
export function ownerKind<Kind extends string>(folder: Kind, valid: RegExp = SAFE_ID) {
  if (!SAFE_ID.test(folder)) throw new Error(`"${folder}" cannot be a folder for owners`)
  // Without the flags that make a pattern remember where it stopped: the same id must always get the same answer.
  const pattern = new RegExp(valid.source, valid.flags.replace(/[gy]/g, ''))
  return {
    /** The owner with this id. Throws for an id that is not one. */
    of(id: string): Owner<Kind> {
      if (typeof id !== 'string' || !pattern.test(id) || !SAFE_ID.test(id)) throw new Error(`not an id of ${folder}`)
      return { kind: folder, id } as Owner<Kind>
    },
    /** Where everything of this owner is kept: a key prefix ending in "/". */
    folder: (owner: Owner<Kind>) => `${folder}/${owner.id}/`,
    /** Where all owners of this kind are kept. */
    all: `${folder}/`,
  }
}

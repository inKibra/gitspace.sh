// Installing cloud versions of one Git LFS file whose object cannot always be downloaded.
//
// Models account-machine/src/git-lfs.ts (hydrateGitLfs, gitLfsWorktreeTree, checkoutGitLfs, gitLfsPointerFiles),
// git-checkpoint.ts (applyGitCacheCheckpoint) and runtime-executor.ts (showPointerFiles).
//
// A version is installed whether or not its object arrives: without it the file is left as its pointer. The next
// version is a patch from what the last one put on disk, so it must know which of the two that was.

module lfs_pointer_install {
  /** The patch starts from the pointer when the disk holds the pointer, even once its object is in the cache. */
  const STANDING: bool
  /** The files left as pointers are recorded and shown. */
  const SHOWN: bool

  var cloud: int                              // the newest version; each has an object of its own
  var held: int                               // the version the checkout holds
  var pointer: bool                           // the file on disk is the pointer of `held`, not its contents
  var cache: Set[int]                         // objects downloaded here
  var reachable: bool                         // objects can be downloaded now
  var refused: bool                           // git refused the last install
  var shown: bool

  action init = all {
    cloud' = 1, held' = 1, pointer' = false, cache' = Set(1), reachable' = true, refused' = false, shown' = false,
  }
  action publish = all {
    cloud < 6,
    cloud' = cloud + 1, held' = held, pointer' = pointer, cache' = cache, reachable' = reachable, refused' = refused, shown' = shown,
  }
  action network = all {
    reachable' = not(reachable),
    cloud' = cloud, held' = held, pointer' = pointer, cache' = cache, refused' = refused, shown' = shown,
  }
  action install = all {
    held < cloud,
    val objects = if (reachable) cache.union(Set(held, cloud)) else cache
    val startsFromPointer = not(objects.contains(held)) or (STANDING and pointer)
    val left = not(objects.contains(cloud))
    all {
      cache' = objects, cloud' = cloud, reachable' = reachable,
      if (startsFromPointer == pointer) all { held' = cloud, pointer' = left, refused' = false, shown' = (SHOWN and left) }
      else all { held' = held, pointer' = pointer, refused' = true, shown' = shown },
    }
  }
  /** Sync now, or the same version offered again. */
  action fill = all {
    SHOWN, held == cloud, pointer, reachable,
    cache' = cache.union(Set(held)), pointer' = false, shown' = false,
    cloud' = cloud, held' = held, reachable' = reachable, refused' = refused,
  }
  action step = any { publish, network, install, fill }

  /** A version is never refused because an object was missing earlier. */
  val neverRefused = not(refused)
  /** A file without its contents is never shown as fine. */
  val pointerIsShown = pointer implies shown
  val all_safe = neverRefused and pointerIsShown
}

module lfs_pointer_install_buggy { import lfs_pointer_install(STANDING = false, SHOWN = false).* }
module lfs_pointer_install_fixed { import lfs_pointer_install(STANDING = true, SHOWN = true).* }

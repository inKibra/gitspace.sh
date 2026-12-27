import { useEffect, useMemo } from 'react';
import { currentDevice } from './device-session.js';
import { WrittenWords } from './written-words.js';

/** What somebody writes in this workspace and has not sent, kept in this browser (written-words.ts). */
export function useKeptWords(projectId: string, workspaceId: string): WrittenWords {
  const words = useMemo(() => new WrittenWords(), [projectId, workspaceId]);
  useEffect(() => {
    let leave: (() => void) | undefined;
    let left = false;
    void currentDevice().then((device) => {
      if (device && !left) leave = words.keepAs([device.userId, device.deviceId, projectId, workspaceId]);
    }, () => { /* A browser whose storage can't be read keeps them on the page alone. */ });
    return () => { left = true; leave?.(); };
  }, [words]);
  return words;
}

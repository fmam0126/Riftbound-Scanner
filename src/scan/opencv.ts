/**
 * The single place the native OpenCV binding is imported.
 *
 * `react-native-fast-opencv` throws from its module body when its native half is
 * absent, which is what a development build made before the dependency existed
 * sees. Both `cardDetect.ts` (finding the card) and `artScan.ts` (recognising it)
 * need those bindings and both must survive their absence, so the import is lazy
 * and cached here rather than repeated: importing lazily turns a missing module
 * into a normal "unavailable" result, and caching means the first failure is not
 * re-attempted and re-warned on every scan.
 *
 * Nothing in this file throws. `null` is the answer, and every caller has a
 * working fallback for it.
 */

export type OpenCvModule = typeof import('react-native-fast-opencv');

let cachedOpenCv: OpenCvModule | null | undefined;

/** The bindings, or null when this build has no OpenCV. */
export function loadOpenCv(): OpenCvModule | null {
    if (cachedOpenCv !== undefined) return cachedOpenCv;
    try {
        cachedOpenCv = require('react-native-fast-opencv') as OpenCvModule;
    } catch (error) {
        console.warn('OpenCV is unavailable:', error);
        cachedOpenCv = null;
    }
    return cachedOpenCv;
}

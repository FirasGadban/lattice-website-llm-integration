import * as React from 'react'
import { flushSync } from 'react-dom'
import { useNavigate } from 'react-router-dom'
import { IoArrowRedoOutline, IoArrowUndoOutline, IoOptionsOutline } from 'react-icons/io5'
import { Banner } from '../components/ui/Banner'
import { Footer } from '../components/ui/Footer'
import { LatticeMenu } from '../components/ui/LatticeMenu'
import { TileMenu, defaultSliderValues } from '../components/ui/TileMenu'
import { Toolbar } from '../components/ui/Toolbar'
import { CalculationOverlay } from '../components/ui/CalculationOverlay'
import { ChatPanel, ChatStart } from '../components/ui/ChatPanel'
import { ViewerScene } from '../components/ViewerScene'
import type { MeshLayer, ViewerSceneHandle, CameraSnapshot } from '../components/ViewerScene'
import { getLatticeSocket } from '../api/socketClient'
import { createFakeChat, downloadSample } from '../api/fakeChat'
import { WorkspaceSync } from '../api/workspace'
import { computeDisplayedLayers } from '../lib/displayedLayers'
import { downloadResults, convertIgsToObj, logCalculation } from '../api/httpClient'
import { meshTextToGzB64, useObjBlobUrl } from '../lib/obj'
import { type CalcOverlayPhase, calcLabelForQueueStatus } from '../lib/progressDisplay'
import { isLogViewerShortcut } from '../lib/logViewerShortcut'
import { useMediaQuery } from '../lib/useMediaQuery'
import { isRunning, useChat } from '../lib/chat'
import defaultTileUrl from '../assets/default_diagonal_tile.obj?url'
import {
  DEFAULT_X_COUNT, DEFAULT_Y_COUNT, DEFAULT_Z_COUNT,
  DEFAULT_TILE_TYPE, DEFAULT_CALC_MODE, DEFAULT_CAMERA_MODE,
  DEFAULT_G1, DEFAULT_G2,
  INITIAL_VIEWER_RESET_KEY,
  RULING,
  DEFAULT_MODEL_COLOR as DEFAULT_MESH_COLOR,
  DEFAULT_BACKGROUND_COLOR,
  DEFAULT_SHADING_MODE, DEFAULT_SPECULAR_GRAY, DEFAULT_SHININESS,
  ACCEPTED_FILE_EXT,
  type ShadingMode,
} from '../lib/parameters'
import { CALC_MODE_DEFS, TESSELLATION_TOLERANCE, TILE_DEFS, type CalcMode, type TileType } from '../calculation_params'
import type { BuildAnswer, CalculateArgs, ExportAnswer, ExportReadyPayload, SurfaceLoadedPayload, ValidationError, WorkspaceChanges } from '../api/types'

/* ─── IGS conversion utility ─── */

/**
 * Sends a .igs file to the server's convert_igs_to_obj endpoint for preview
 * purposes, and also returns the original IGS bytes (base64) so the caller
 * can resend them at Calculate time — the backend no longer persists
 * uploaded files between requests.
 */
async function convertIgsFile(file: File, tolerance: number): Promise<{ objFile: File; igsB64: string }> {
  const [{ objB64 }, igsB64, ...rest] =
    await Promise.all([convertIgsToObj(file, tolerance), fileToBase64(file)])
  if (import.meta.env.DEV) {
    console.log("rest:", rest)
  }
  const binary = atob(objB64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  const objName = file.name.replace(/\.igs$/i, '.obj')
  const objFile = new File([bytes], objName, { type: 'application/octet-stream' })
  return { objFile, igsB64 }
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result as string
      resolve(result.slice(result.indexOf(',') + 1))
    }
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}

/* ─── Chat ─── */

const isFakeChat = import.meta.env.VITE_CHAT === 'fake'

const downloadChatFile = ({ download_token, file_type }: ExportReadyPayload) =>
  isFakeChat ? downloadSample() : downloadResults(download_token, file_type)

const ANOTHER_BUILD = 'Another build is already running.'

/* ─── ToolPage ─── */

export function ToolPage() {
  const navigate = useNavigate()
  // Below this width the three panels stack vertically (phones / narrow tablets).
  const isNarrow = useMediaQuery('(max-width: 900px)')
  const socket = getLatticeSocket()
  // One for each visit: the page forgets its settings when the user leaves it, and gets them back from the server.
  const [workspace] = React.useState(() => new WorkspaceSync(isFakeChat ? createFakeChat() : socket))

  /* ── UI state ── */
  const [cameraMode, setCameraMode]               = React.useState<'perspective' | 'orthographic'>(DEFAULT_CAMERA_MODE)
  const [viewerResetKey, setViewerResetKey]       = React.useState(INITIAL_VIEWER_RESET_KEY)
  /* Tracks what kind of action triggered the last backend call so the result
     handler knows whether to reset the viewer camera. null = no reset. */
  const pendingResetKey = React.useRef<string | null>(null)

  /* ── Camera-mode toggle: preserve position/rotation/zoom across the remount ──
     ViewerScene remounts its Canvas on a perspective↔orthographic switch, so the
     live transform has to be captured synchronously (via the imperative handle)
     *before* cameraMode changes, then handed to the next mount to restore.
     State (not a ref) so React batches it with the cameraMode update and
     ViewerScene reads it as a normal prop rather than a ref during render. */
  const viewerSceneRef = React.useRef<ViewerSceneHandle>(null)
  const [pendingCameraSnapshot, setPendingCameraSnapshot] = React.useState<CameraSnapshot | null>(null)

  /* ── Force-remount the viewer's Canvas after the window settles from a
     resize (in particular, a browser zoom change). react-three-fiber
     tracks its container's size via ResizeObserver and sometimes gets
     stuck on a stale/incorrect measurement after a zoom change — observed
     as the canvas's own inline height ballooning and never correcting
     itself, even though the surrounding CSS box is the right size. A full
     remount forces a clean re-measurement; pendingCameraSnapshot (the same
     mechanism the perspective/orthographic toggle already uses) makes it
     invisible — same camera position, freshly correct canvas size.
     Debounced so we remount once after zooming settles, not on every
     intermediate tick while the user is still actively zooming. */
  const [viewerRemountNonce, setViewerRemountNonce] = React.useState(0)
  React.useEffect(() => {
    let timeoutId: number | undefined
    const handleResize = () => {
      if (timeoutId !== undefined) window.clearTimeout(timeoutId)
      timeoutId = window.setTimeout(() => {
        setPendingCameraSnapshot(viewerSceneRef.current?.getCameraSnapshot() ?? null)
        setViewerRemountNonce(n => n + 1)
      }, 300)
    }
    window.addEventListener('resize', handleResize)
    return () => {
      window.removeEventListener('resize', handleResize)
      if (timeoutId !== undefined) window.clearTimeout(timeoutId)
    }
  }, [])

  /* ── Tile state ── */
  const [tileType, setTileType]           = React.useState<TileType>(DEFAULT_TILE_TYPE)
  const [tileSliderValues, setTileSliderValues] = React.useState(defaultSliderValues(DEFAULT_TILE_TYPE))
  const [tilePreviewGzB64, setTilePreviewGzB64] = React.useState<string | null>(null)

  /* ── Lattice params ── */
  const [nt1, setNt1]               = React.useState(DEFAULT_X_COUNT)
  const [nt2, setNt2]               = React.useState(DEFAULT_Y_COUNT)
  const [nt3, setNt3]               = React.useState(DEFAULT_Z_COUNT)
  const [g1, setG1]                 = React.useState(DEFAULT_G1)
  const [g2, setG2]                 = React.useState(DEFAULT_G2)
  const [calcMode, setCalcMode]     = React.useState<CalcMode>(DEFAULT_CALC_MODE)
  const [extrudeLength, setExtrudeLength] = React.useState(10.0)
  const [meshColor, setMeshColor]     = React.useState<string>(DEFAULT_MESH_COLOR)
  const [backgroundColor, setBackgroundColor]     = React.useState<string>(DEFAULT_BACKGROUND_COLOR)
  const [shadingMode, setShadingMode] = React.useState<ShadingMode>(DEFAULT_SHADING_MODE)
  const [specularGray, setSpecularGray] = React.useState<number>(DEFAULT_SPECULAR_GRAY)
  const [shininess, setShininess]     = React.useState<number>(DEFAULT_SHININESS)


  /* ── File / result state ── */
  const [uploadedFile, setUploadedFile]   = React.useState<File | null>(null)
  const [uploadedIgsB64, setUploadedIgsB64] = React.useState<string | null>(null)
  const [resultGzB64, setResultGzB64]     = React.useState<string | null>(null)
  const [downloadToken, setDownloadToken] = React.useState<string | null>(null)
  const [isCalculating, setIsCalculating] = React.useState(false)
  const [overlayPhase, setOverlayPhase]   = React.useState<CalcOverlayPhase>('calculating')
  const [queueWaitingLabel, setQueueWaitingLabel] = React.useState('')
  const [errorMsg, setErrorMsg]           = React.useState<string | null>(null)
  const [queueBusyMsg, setQueueBusyMsg]   = React.useState<string | null>(null)

  const appContentRef = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    const el = appContentRef.current
    if (!el) return
    // Imperative attribute, not the JSX `inert` prop — sidesteps any gap in
    // @types/react's DOM attribute typings for `inert`. Freezes both
    // pointer and keyboard access to everything except the overlay itself,
    // which must render OUTSIDE this wrapper (see the return statement) so
    // it isn't made inert along with the rest of the page.
    if (isCalculating) {
      el.setAttribute('inert', '')
    } else {
      el.removeAttribute('inert')
    }
  }, [isCalculating])

  const handleCameraModeChange = React.useCallback((mode: 'perspective' | 'orthographic') => {
    setErrorMsg(null)
    setPendingCameraSnapshot(viewerSceneRef.current?.getCameraSnapshot() ?? null)
    setCameraMode(mode)
  }, [setErrorMsg, setPendingCameraSnapshot, setCameraMode])

  /* ── Second file slot for ruling mode ── */
  const [uploadedFile2, setUploadedFile2] = React.useState<File | null>(null)
  const [uploadedIgsB64_2, setUploadedIgsB64_2] = React.useState<string | null>(null)

  /* ── The server's names for the loaded surfaces, for the chat ── */
  const [surfaceIds, setSurfaceIds] = React.useState<string[]>([])

  /* ── Tessellation tolerance + original IGS file references for re-conversion ── */
  const [igsConversionTolerance, setIgsConversionTolerance] = React.useState<number>(TESSELLATION_TOLERANCE.default)
  // Keep a reference to the original File objects so tolerance changes can re-convert
  const [originalIgsFile,  setOriginalIgsFile]  = React.useState<File | null>(null)
  const [originalIgsFile2, setOriginalIgsFile2] = React.useState<File | null>(null)

  /* ── Blob URLs for uploaded surface files (created here, consumed by layer assembly) ── */
  const uploadedBlobUrl = React.useMemo(
    () => uploadedFile ? URL.createObjectURL(uploadedFile) : undefined,
    [uploadedFile]
  )
  React.useEffect(() => () => { if (uploadedBlobUrl) URL.revokeObjectURL(uploadedBlobUrl) }, [uploadedBlobUrl])

  const uploadedBlobUrl2 = React.useMemo(
    () => uploadedFile2 ? URL.createObjectURL(uploadedFile2) : undefined,
    [uploadedFile2]
  )
  React.useEffect(() => () => { if (uploadedBlobUrl2) URL.revokeObjectURL(uploadedBlobUrl2) }, [uploadedBlobUrl2])

  /* ── Blob URL for calculation result (gz+b64 → Blob URL) ── */
  const resultBlobUrl = useObjBlobUrl(resultGzB64)

  /* ── Macro shape preview state ── */
  const [macroShapeGzB64, setMacroShapeGzB64] = React.useState<string | null>(null)
  const macroShapeBlobUrl = useObjBlobUrl(macroShapeGzB64)
  const pendingMacroCountRef   = React.useRef(0)
  const uploadedIgsB64Ref      = React.useRef<string | null>(null)
  React.useEffect(() => { uploadedIgsB64Ref.current = uploadedIgsB64 }, [uploadedIgsB64])
  const isCalculatingRef = React.useRef(false)
  React.useEffect(() => { isCalculatingRef.current = isCalculating }, [isCalculating])

  /* ── Layer assembly ──
     Only updates once all currently-obtainable information (surfaces +
     macro shape) is ready; freezes on the previous render while waiting on
     a macro-shape recalculation instead of flashing a bare surface. See
     computeDisplayedLayers for the exact rules. */
  const [displayedLayers, setDisplayedLayers] = React.useState<MeshLayer[]>([])
  // Derived during render (React's "store info from previous renders" pattern)
  // rather than in an effect, so the viewer never paints a stale frame. The
  // input comparison is what stops this from re-rendering forever.
  const layerInputs = { calcMode, resultBlobUrl, uploadedBlobUrl, uploadedBlobUrl2, macroShapeBlobUrl }
  const [prevLayerInputs, setPrevLayerInputs] = React.useState(layerInputs)
  const layerInputsChanged = (Object.keys(layerInputs) as (keyof typeof layerInputs)[])
    .some(k => layerInputs[k] !== prevLayerInputs[k])
  // If the blob-URL-derived upload count doesn't match the raw file count yet,
  // skip rather than compute from stale blob URLs — that could overwrite an
  // explicit reset (handleCalcModeChange's setDisplayedLayers([])).
  const rawUploadedCount  = (uploadedFile ? 1 : 0) + (uploadedFile2 ? 1 : 0)
  const blobUploadedCount = (uploadedBlobUrl ? 1 : 0) + (uploadedBlobUrl2 ? 1 : 0)
  if (layerInputsChanged && rawUploadedCount === blobUploadedCount) {
    setPrevLayerInputs(layerInputs)
    setDisplayedLayers(prev => computeDisplayedLayers(layerInputs, prev))
  }

  /* ── Validation errors aggregated from child components ── */
  // A ref, so that a build in the same render as a correction does not see the old error.
  const validationErrorsRef = React.useRef<Record<string, ValidationError[]>>({})
  const handleValidationChange = React.useCallback((source: string, errors: ValidationError[]) => {
    validationErrorsRef.current[source] = errors
  }, [])

  /* Ref so socket callbacks always see the current calcMode without a stale closure */
  const calcModeRef = React.useRef<CalcMode>(calcMode)
  React.useEffect(() => { calcModeRef.current = calcMode }, [calcMode])

  /* Refs so the result handler can tell whether the main canvas already has
     an uploaded file or a calculation result to show, without a stale closure */
  const uploadedFileRef = React.useRef<File | null>(uploadedFile)
  React.useEffect(() => { uploadedFileRef.current = uploadedFile }, [uploadedFile])

  const downloadTokenRef = React.useRef<string | null>(downloadToken)
  React.useEffect(() => { downloadTokenRef.current = downloadToken }, [downloadToken])

  /* Stashes the filename + args of the most recent completed calculation so
     the auto-fit-complete handler can upload a snapshot once the camera
     finishes fitting to the newly rendered result. Cleared (read-once) by
     handleAutoFitComplete regardless of whether it was set, so unrelated
     auto-fits (plain uploads, tile previews) never reuse stale data. */
  const pendingSnapshotRef = React.useRef<{ filename: string; args: CalculateArgs; savedInputPaths: string[] } | null>(null)


  /* ── The build that the chat asked for and still waits for ── */
  const chatBuildRef = React.useRef<((answer: BuildAnswer) => void) | null>(null)
  const answerChat = React.useCallback((status: BuildAnswer['status'], message?: string) => {
    chatBuildRef.current?.({ status, message })
    chatBuildRef.current = null
  }, [])
  // What the running and the last finished build were made from, to tell whether an export is up to date.
  const runningBuildRef = React.useRef('')
  const finishedBuildRef = React.useRef('')

  /* ── Load bundled default tile on mount so preview is ready without a server round-trip ── */
  React.useEffect(() => {
    fetch(defaultTileUrl)
      .then(r => r.text())
      .then(text => {
        setTilePreviewGzB64(meshTextToGzB64(text))
        setResultGzB64(meshTextToGzB64(text))
      })
      .catch(() => {/* preview stays null; first slider commit will populate it */})
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /* ── Socket subscriptions ── */
  React.useEffect(() => {
    const unsubResult = socket.onResult(payload => {
      if (import.meta.env.DEV) {
        console.log("[DEV] socket: onResult: ", payload)
      }
      if (payload.kind === 'tile_obj') {
        // Tile preview from calculate_tile — update mini-preview, and the main
        // viewer only when it has nothing else to show (no uploaded file or
        // calculation result, and not in ruling mode)
        setTilePreviewGzB64(payload.obj_gz_b64)
        if (calcModeRef.current !== RULING && !uploadedFileRef.current && !downloadTokenRef.current) {
          setResultGzB64(payload.obj_gz_b64)
          if (pendingResetKey.current !== null) {
            setViewerResetKey(pendingResetKey.current)
            pendingResetKey.current = null
          }
        }
      } else {
        // model_obj — either a macro shape preview or a real calculation result
        if (payload.silent ?? pendingMacroCountRef.current > 0) {
          pendingMacroCountRef.current = Math.max(0, pendingMacroCountRef.current - 1)
          if (payload.obj_gz_b64) {
            setMacroShapeGzB64(payload.obj_gz_b64)
          }
          // else: more responses still expected — intermediate response discarded silently
        } else {
          setIsCalculating(false)
          setOverlayPhase('calculating')
          setResultGzB64(payload.obj_gz_b64)
          setDownloadToken(payload.download_token)
          finishedBuildRef.current = runningBuildRef.current
          answerChat('done')
          if (payload.args_echo) {
            pendingSnapshotRef.current = {
              filename: payload.filename, args: payload.args_echo,
              savedInputPaths: payload.saved_input_paths ?? [],
            }
          }
          if (pendingResetKey.current !== null) {
            setViewerResetKey(pendingResetKey.current)
            pendingResetKey.current = null
          }
        }
      }
    })
    const unsubError = socket.onError(err => {
      if (err.silent) {  // only a preview failed, so a real build goes on
        pendingMacroCountRef.current = Math.max(0, pendingMacroCountRef.current - 1)
        setErrorMsg(err.message)
        return
      }
      answerChat('failed', err.message)
      pendingMacroCountRef.current = 0
      setIsCalculating(false)
      setOverlayPhase('calculating')
      setErrorMsg(err.message)
    })
    const unsubDisconnect = socket.onDisconnect(() => {
      answerChat('failed', 'The page lost its connection.')
      setDownloadToken(null)  // the server deletes the build on disconnect
      if (!isCalculatingRef.current) return
      pendingMacroCountRef.current = 0
      setIsCalculating(false)
      setOverlayPhase('calculating')
      setErrorMsg('Lost connection to the server during calculation. Please try again.')
    })
    const unsubUpdate = socket.onUpdate(upd => {
      // `update` carries no `silent` flag (unlike queue_status/queue_rejected), so it
      // may belong to an in-flight background macro preview rather than this user's
      // real calculation. A non-zero pendingMacroCountRef means exactly that — skip it.
      if (!isCalculatingRef.current || pendingMacroCountRef.current > 0) return
      flushSync(() => setOverlayPhase(upd.type === 'progress_end' || upd.type === 'progress_sending' ? 'finalizing' : 'calculating'))
    })
    const unsubQueueStatus = socket.onQueueStatus(status => {
      if (status.silent) return  // background macro-preview call — never surfaced
      setOverlayPhase(status.state === 'waiting' ? 'waiting' : 'calculating')
      setQueueWaitingLabel(calcLabelForQueueStatus(status))
    })
    const unsubQueueRejected = socket.onQueueRejected(rejection => {
      if (rejection.silent) {
        // A background macro-preview call was bounced; it will never
        // produce a result, so release the counter the same way a normal
        // response would.
        if (pendingMacroCountRef.current > 0) pendingMacroCountRef.current -= 1
        return
      }
      pendingMacroCountRef.current = 0
      setIsCalculating(false)
      setOverlayPhase('calculating')
      setQueueBusyMsg(rejection.message)
      answerChat('rejected', rejection.message)
    })
    return () => { unsubResult(); unsubError(); unsubDisconnect(); unsubUpdate(); unsubQueueStatus(); unsubQueueRejected(); answerChat('failed', 'The user left the tool page.') }
  }, [socket, answerChat])

  /* ── Hidden log-viewer access (Ctrl+Shift+L) ── */
  React.useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!isLogViewerShortcut(e)) return
      const origin = import.meta.env.VITE_BACKEND_URL ?? import.meta.env.VITE_BACKEND_LOCAL_URL ?? ''
      window.open(`${origin}/viewlog`, '_blank', 'noopener,noreferrer')
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  /* ── Auto-trigger macro shape preview when surfaces are uploaded ── */
  // Uses nt1=nt2=nt3=0 so the DLL returns the bounding envelope with no lattice.
  React.useEffect(() => {
    const requiredFiles = CALC_MODE_DEFS[calcMode].requiredFilesCount
    if (calcMode === RULING || requiredFiles === 2) {
      if (!uploadedIgsB64 || !uploadedIgsB64_2) return
    } else {
      if (!uploadedIgsB64) return
    }

    pendingMacroCountRef.current += 1
    socket.calculate({
      filename: uploadedFile?.name ?? 'surface.igs',
      surface_b64: uploadedIgsB64,
      ...(calcMode === RULING ? { surface2_b64: uploadedIgsB64_2! } : {}),
      client_ts: performance.now(),
      args: {
        tileType,
        calcMode,
        nt1: 0, nt2: 0, nt3: 0,
        g1, g2,
        tileParams: tileSliderValues,
        extrudeLength,
      },
      tolerance: igsConversionTolerance,
      silent: true,
    })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  // extrudeLength intentionally omitted: a separate debounced effect handles it.
  }, [uploadedIgsB64, uploadedIgsB64_2, calcMode])

  /* ── Re-trigger macro shape when extrudeLength changes (extrusion mode only) ── */
  React.useEffect(() => {
    if (calcModeRef.current !== 'extrusion' || !uploadedIgsB64Ref.current) return
    const igsB64 = uploadedIgsB64Ref.current
    const timer = setTimeout(() => {
      if (isCalculatingRef.current) return  // don't interfere with an in-progress calculation
      // setMacroShapeGzB64(null)
      pendingMacroCountRef.current += 1
      socket.calculate({
        filename: uploadedFile?.name ?? 'surface.igs',
        surface_b64: igsB64,
        client_ts: performance.now(),
        args: {
          tileType,
          calcMode: calcModeRef.current,
          nt1: 0, nt2: 0, nt3: 0,
          g1, g2,
          tileParams: tileSliderValues,
          extrudeLength,
        },
        tolerance: igsConversionTolerance,
        silent: true,
      })
    }, 500)
    return () => clearTimeout(timer)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [extrudeLength, igsConversionTolerance])
  
  /* ── Tile param change → update state only (no backend call on drag) ── */
  const handleTileSliderChange = React.useCallback((values: number[]) => {
    setTileSliderValues(values)
  }, [])
  
  /* ── Surfaces that are still loading ── */
  // Goes up when the surfaces change, so that a slow conversion cannot bring an old one back.
  const surfaceLoadRef = React.useRef(0)
  // The slots whose files the chat's server still sends. It also sends files that the page still has, after a reconnect.
  const awaitedSlotsRef = React.useRef(new Set<number>())
  const surfaceLoadErrorRef = React.useRef<string | null>(null)
  const dropLoadingSurfaces = React.useCallback(() => {
    awaitedSlotsRef.current.clear()
    surfaceLoadErrorRef.current = null
    return surfaceLoadRef.current += 1
  }, [])

  /* ── Tessellation tolerance commit → re-convert surfaces + recalc tile, no Effect needed:
     this only ever fires from the Tolerance slider's onValueCommit (LatticeMenu.tsx),
     so the work belongs in the handler, not in an Effect reacting to the resulting state.
     The surface re-conversion (HTTP, hits the DLL's IGS→OBJ path) and the tile
     recalculation (socket, hits the DLL's tile path) must not run concurrently —
     the DLL isn't thread-safe, so overlapping calls corrupt each other's output.
     Wait for the conversions to fully settle before firing calculateTile. ── */
  const handleToleranceChange = React.useCallback((v: number) => {
    setErrorMsg(null)
    setIgsConversionTolerance(v)
    const conversions: Promise<void>[] = []
    const load = surfaceLoadRef.current
    if (originalIgsFile) {
      conversions.push(
        convertIgsFile(originalIgsFile, v)
          .then(({ objFile, igsB64 }) => {
            if (load !== surfaceLoadRef.current) return
            setUploadedFile(objFile)
            setUploadedIgsB64(igsB64)
          })
          .catch(() => {/* ignore re-conversion failures silently */})
      )
    }
    if (originalIgsFile2) {
      conversions.push(
        convertIgsFile(originalIgsFile2, v)
          .then(({ objFile, igsB64 }) => {
            if (load !== surfaceLoadRef.current) return
            setUploadedFile2(objFile)
            setUploadedIgsB64_2(igsB64)
          })
          .catch(() => {})
      )
    }
    Promise.all(conversions).then(() => {
      socket.calculateTile({ type: tileType, values: tileSliderValues, tolerance: v })
    })
  }, [originalIgsFile, originalIgsFile2, tileType, tileSliderValues, socket, setErrorMsg])

  /* ── Tile param commit (mouse-up or badge Enter) → calculateTile, no camera reset ── */
  const handleTileSliderCommit = React.useCallback((values: number[]) => {
    setErrorMsg(null)
    pendingResetKey.current = null
    socket.calculateTile({ type: tileType,
      values, tolerance: igsConversionTolerance })
  }, [socket, tileType, igsConversionTolerance, setErrorMsg])

  const handleTileTypeChange = React.useCallback((type: TileType) => {
    setErrorMsg(null)
    pendingResetKey.current = type
    setTileType(type)
    const defaults = defaultSliderValues(type)
    setTileSliderValues(defaults)
    socket.calculateTile({ type, values: defaults,
      tolerance: igsConversionTolerance })
  }, [socket, igsConversionTolerance, setErrorMsg])

  const handleCalcModeChange = React.useCallback((mode: CalcMode) => {
    dropLoadingSurfaces()
    pendingMacroCountRef.current = 0
    setErrorMsg(null)
    setUploadedFile(null)
    setUploadedIgsB64(null)
    setOriginalIgsFile(null)
    setUploadedFile2(null)
    setUploadedIgsB64_2(null)
    setOriginalIgsFile2(null)
    setResultGzB64(null)
    setDownloadToken(null)
    setMacroShapeGzB64(null)
    setDisplayedLayers([])
    setSurfaceIds([])
    setCalcMode(mode)
  }, [dropLoadingSurfaces])

  /* ── File upload ── */
  const handleFilesAdd = React.useCallback(async (files: File[]) => {
    setResultGzB64(null)
    setErrorMsg(null)
    pendingMacroCountRef.current = 0

    const rejected = files.find(
      (file) => ('.' + file.name.split('.').pop()?.toLowerCase()) !== ACCEPTED_FILE_EXT
    )
    if (rejected) {
      setErrorMsg(`Unsupported file type: "${rejected.name}". Only ${ACCEPTED_FILE_EXT} files are accepted.`)
      return
    }

    const load = dropLoadingSurfaces()
    setSurfaceIds([])
    const required = CALC_MODE_DEFS[calcMode].requiredFilesCount
    if (files.length !== required) {
      setErrorMsg(`${calcMode === RULING ? 'Ruling' : CALC_MODE_DEFS[calcMode].label} mode requires exactly ${required} surface file${required > 1 ? 's' : ''} — upload them all at once.`)
      // Clear anything previously loaded so the UI can't end up holding a stale partial pair.
      setUploadedFile(null)
      setUploadedIgsB64(null)
      setOriginalIgsFile(null)
      setUploadedFile2(null)
      setUploadedIgsB64_2(null)
      setOriginalIgsFile2(null)
      setMacroShapeGzB64(null)
      setDownloadToken(null)
      return
    }

    setViewerResetKey('file-' + Date.now())
    try {
      const results = await Promise.all(files.map(f => convertIgsFile(f, igsConversionTolerance)))
      if (load !== surfaceLoadRef.current) return
      setOriginalIgsFile(files[0])
      setUploadedFile(results[0].objFile)
      setUploadedIgsB64(results[0].igsB64)
      if (required === 2) {
        setOriginalIgsFile2(files[1])
        setUploadedFile2(results[1].objFile)
        setUploadedIgsB64_2(results[1].igsB64)
      }
    } catch (err) {
      if (load === surfaceLoadRef.current) setErrorMsg(err instanceof Error ? err.message : 'Failed to convert IGS file')
    }
  }, [calcMode, igsConversionTolerance, dropLoadingSurfaces])

  /* ── Clear handlers ── */
  const handleClear1 = React.useCallback(() => {
    dropLoadingSurfaces()
    pendingMacroCountRef.current = 0
    setUploadedFile(null)
    setUploadedIgsB64(null)
    setOriginalIgsFile(null)
    setMacroShapeGzB64(null)
    setResultGzB64(null)
    setDownloadToken(null)
    setSurfaceIds([])
  }, [dropLoadingSurfaces])

  const handleClear2 = React.useCallback(() => {
    dropLoadingSurfaces()
    pendingMacroCountRef.current = 0
    setUploadedFile2(null)
    setUploadedIgsB64_2(null)
    setOriginalIgsFile2(null)
    setMacroShapeGzB64(null)
    setSurfaceIds([])
  }, [dropLoadingSurfaces])

  /* ── Changes from the chat ──
     Nothing here may report to the server: it already has these values. */
  // The tile as last set. A second chat change can arrive before React renders the first.
  const tileRef = React.useRef({ type: tileType, values: tileSliderValues })
  React.useEffect(() => { tileRef.current = { type: tileType, values: tileSliderValues } }, [tileType, tileSliderValues])
  const surfaceLoadsRef = React.useRef<Promise<unknown>>(Promise.resolve())

  const applyChatChanges = React.useCallback((changes: WorkspaceChanges) => {
    const apply = <T,>(value: T | undefined, set: (value: T) => void) => { if (value !== undefined) set(value) }
    if (changes.calc_mode || changes.surfaces) {
      const pendingPreviews = pendingMacroCountRef.current
      apply(changes.calc_mode, handleCalcModeChange)
      // Both slots go, also when one surface stays: an old and a new one together can crash the engine.
      handleClear1()
      handleClear2()
      apply(changes.surfaces, setSurfaceIds)
      awaitedSlotsRef.current = new Set(changes.surfaces?.keys())
      // The handlers above forget the previews still on their way, which would then count as real builds.
      pendingMacroCountRef.current = pendingPreviews
    }
    apply(changes.extrude_length, setExtrudeLength)
    apply(changes.nt1, setNt1)
    apply(changes.nt2, setNt2)
    apply(changes.nt3, setNt3)
    apply(changes.g1, setG1)
    apply(changes.g2, setG2)
    apply(changes.mesh_color, setMeshColor)
    apply(changes.background_color, setBackgroundColor)
    apply(changes.shading_mode, setShadingMode)
    apply(changes.specular_gray, setSpecularGray)
    apply(changes.shininess, setShininess)
    apply(changes.camera_mode, handleCameraModeChange)

    const current = tileRef.current
    const type = changes.tile_type ?? current.type
    const { sliders } = TILE_DEFS[type]
    if (!changes.tile_type && !sliders.some(({ field }) => field in changes)) return
    const values = sliders.map(({ field, defaultValue }, i) =>
      changes[field] ?? (type === current.type ? current.values[i] : defaultValue))
    tileRef.current = { type, values }
    setTileType(type)
    setTileSliderValues(values)
    // During a build, this key belongs to the build.
    if (!isCalculatingRef.current) pendingResetKey.current = changes.tile_type ?? null
    socket.calculateTile({ type, values, tolerance: igsConversionTolerance })
  }, [handleCalcModeChange, handleClear1, handleClear2, handleCameraModeChange, socket, igsConversionTolerance])

  const loadChatSurface = React.useCallback(async ({ slot, name, igs_b64 }: SurfaceLoadedPayload) => {
    if (!awaitedSlotsRef.current.delete(slot)) return
    const load = surfaceLoadRef.current
    try {
      const file = new File([Uint8Array.from(atob(igs_b64), char => char.charCodeAt(0))], name)
      const { objFile, igsB64 } = await convertIgsFile(file, igsConversionTolerance)
      if (load !== surfaceLoadRef.current) return
      if (slot === 0) {
        setOriginalIgsFile(file)
        setUploadedFile(objFile)
        setUploadedIgsB64(igsB64)
      } else {
        setOriginalIgsFile2(file)
        setUploadedFile2(objFile)
        setUploadedIgsB64_2(igsB64)
      }
      setResultGzB64(null)  // a tile preview that arrived meanwhile would hide the surface
      setViewerResetKey('file-' + Date.now())
    } catch (err) {
      if (load !== surfaceLoadRef.current) return
      surfaceLoadErrorRef.current = err instanceof Error ? err.message : 'Failed to convert IGS file'
      setErrorMsg(surfaceLoadErrorRef.current)
      setSurfaceIds([])  // the chat can select it again
    }
  }, [igsConversionTolerance])

  React.useEffect(() => workspace.onWorkspacePatch(applyChatChanges), [workspace, applyChatChanges])
  React.useEffect(() => workspace.onSurfaceLoaded(surface => {
    surfaceLoadsRef.current = Promise.all([surfaceLoadsRef.current, loadChatSurface(surface)])
  }), [workspace, loadChatSurface])

  /* ── The settings by their names on the server ── */
  const settings = React.useMemo((): WorkspaceChanges => ({
    calc_mode: calcMode, surfaces: surfaceIds, extrude_length: extrudeLength,
    nt1, nt2, nt3, g1, g2,
    tile_type: tileType,
    ...Object.fromEntries(TILE_DEFS[tileType].sliders.map(({ field }, i) => [field, tileSliderValues[i]])),
    mesh_color: meshColor, background_color: backgroundColor,
    shading_mode: shadingMode, specular_gray: specularGray, shininess,
    camera_mode: cameraMode,
  }), [calcMode, surfaceIds, extrudeLength, nt1, nt2, nt3, g1, g2, tileType, tileSliderValues,
    meshColor, backgroundColor, shadingMode, specularGray, shininess, cameraMode])
  React.useLayoutEffect(() => workspace.setPage(settings), [workspace, settings])

  const handleTravel = async (type: 'undo' | 'redo') => setErrorMsg((await workspace.travel(type)).error ?? null)

  /* ── Calculate ── */
  // What a build is made from.
  const getBuildInputs = React.useCallback(() => JSON.stringify([
    calcMode, tileType, nt1, nt2, nt3, g1, g2, tileSliderValues, extrudeLength, igsConversionTolerance,
    uploadedIgsB64, uploadedIgsB64_2,
  ]), [calcMode, tileType, nt1, nt2, nt3, g1, g2, tileSliderValues, extrudeLength, igsConversionTolerance,
    uploadedIgsB64, uploadedIgsB64_2])

  const handleCalculate = React.useCallback(async (fromChat: boolean) => {
    const refuse = (message: string) => {
      setErrorMsg(message)
      if (fromChat) answerChat('rejected', message)
    }
    setErrorMsg(null)
    setQueueBusyMsg(null)
    pendingMacroCountRef.current = 0  // cancel any in-flight macro preview routing
    const allErrors = Object.values(validationErrorsRef.current).flat()
    if (allErrors.length > 0) {
      refuse(allErrors[0].message)
      return
    }

    if (calcMode === RULING) {
      if (!uploadedFile && !uploadedFile2) {
        refuse('Please upload both surface files')
        return
      }
      if (!uploadedFile || !uploadedIgsB64) {
        refuse('Please upload Surface 1')
        return
      }
      if (!uploadedFile2 || !uploadedIgsB64_2) {
        refuse('Please upload Surface 2')
        return
      }
    } else {
      if (!uploadedFile || !uploadedIgsB64) {
        refuse('Please upload a 3D file first')
        return
      }
    }
    pendingResetKey.current = 'calc-' + Date.now()
    setIsCalculating(true)
    setOverlayPhase('calculating')
    setQueueWaitingLabel('')
    const calculateArgs = {
      filename: uploadedFile!.name,
      surface_b64: uploadedIgsB64!,
      ...(calcMode === RULING ? { surface2_b64: uploadedIgsB64_2! } : {}),
      client_ts: performance.now(),
      args: { tileType, calcMode, nt1, nt2, nt3, g1, g2, tileParams: tileSliderValues, extrudeLength },
      tolerance: igsConversionTolerance
    }
    runningBuildRef.current = getBuildInputs()
    // The chat's build can still wait for a surface. It must not get the result of the user's build.
    if (!fromChat) answerChat('rejected', ANOTHER_BUILD)
    socket.calculate(calculateArgs)
  }, [calcMode, uploadedFile, uploadedFile2, uploadedIgsB64, uploadedIgsB64_2, nt1, nt2, nt3, g1, g2, tileSliderValues, tileType, extrudeLength, igsConversionTolerance, socket, setErrorMsg, setQueueBusyMsg, answerChat, getBuildInputs])

  /* ── Builds and exports that the chat asks for ── */
  const [chatBuilds, setChatBuilds] = React.useState(0)
  React.useEffect(() => workspace.onBuildRequest(async answer => {
    if (isCalculatingRef.current || chatBuildRef.current) {
      answer({ status: 'rejected', message: ANOTHER_BUILD })
      return
    }
    chatBuildRef.current = answer
    await surfaceLoadsRef.current
    if (chatBuildRef.current !== answer) return  // the chat already has its answer
    if (surfaceLoadErrorRef.current) {
      answerChat('rejected', surfaceLoadErrorRef.current)
      return
    }
    setChatBuilds(count => count + 1)
  }), [workspace, answerChat])
  // Stop also ends a build that still waits for a surface.
  React.useEffect(() => workspace.onChatEvent(({ type }) => {
    if (type === 'done' || type === 'error') chatBuildRef.current = null
  }), [workspace])
  // Effects, so that the build and the export have every change that the chat made before them.
  React.useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- it runs once for each request, not in a loop
    if (chatBuildRef.current) void handleCalculate(true)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatBuilds])

  const [answerExport, setAnswerExport] = React.useState<(answer: ExportAnswer) => void>()
  React.useEffect(() => workspace.onExportRequest(answer => setAnswerExport(() => answer)), [workspace])
  React.useEffect(() => {
    answerExport?.({ download_token: downloadToken, is_current: finishedBuildRef.current === getBuildInputs() })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [answerExport])

  /* ── Export ── */
  const handleExportObj = React.useCallback(() => {
    if (!downloadToken) return
    setErrorMsg(null)
    downloadResults(downloadToken, 'obj').catch(() => setErrorMsg('Download failed'))
  }, [downloadToken, setErrorMsg])

  const handleExportIgs = React.useCallback(() => {
    if (!downloadToken) return
    setErrorMsg(null)
    downloadResults(downloadToken, 'igs').catch(() => setErrorMsg('Download failed'))
  }, [downloadToken, setErrorMsg])

  /* ── Stable derived callbacks to avoid inline lambdas on memoized children ── */
  const handleViewerFileDrop = React.useCallback((files: File[]) => handleFilesAdd(files), [handleFilesAdd])

  /* ── Auto-fit-complete → upload a calc-log snapshot, but only when the
     fit was triggered by a completed calculation (pendingSnapshotRef set) ── */
  const handleAutoFitComplete = React.useCallback((canvas: HTMLCanvasElement | null) => {
    const pending = pendingSnapshotRef.current
    pendingSnapshotRef.current = null
    if (!pending || !canvas) return
    // Two rAFs: the first fires before R3F's invalidate()-scheduled render (rAF-B),
    // the second fires after it, so toBlob captures the newly rendered frame.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        canvas.toBlob(blob => {
          if (!blob) return
          logCalculation(blob, pending.filename, pending.args, pending.savedInputPaths).catch(err => {
            console.warn('calc log snapshot failed to upload', err)
          })
        }, 'image/png')
      })
    })
  }, [])

  const fileNames = React.useMemo(
    () => [
      uploadedFile?.name ?? originalIgsFile?.name,
      uploadedFile2?.name,
    ].filter((n): n is string => !!n),
    [uploadedFile, uploadedFile2, originalIgsFile]
  )

  const showDropHint = !uploadedFile && !originalIgsFile && !downloadToken

  const handleFileRemove = React.useCallback((name: string) => {
    if (uploadedFile?.name === name || originalIgsFile?.name === name) handleClear1()
    else if (uploadedFile2?.name === name) handleClear2()
    setErrorMsg(null)
  }, [uploadedFile, uploadedFile2, originalIgsFile, handleClear1, handleClear2])

  /* ── Chat ── */
  const chat = useChat(workspace)
  const isChatOn = chat.isOn
  React.useEffect(() => workspace.start(), [workspace])  // after all the effects that listen
  const [isManual, setIsManual] = React.useState(false)
  const [showSettings, setShowSettings] = React.useState(false)
  const isChatStarted = isManual || chat.turns.length > 0
  const handleNewChat = () => {
    setIsManual(true)  // the first screen would hide the model
    chat.startNew()
  }
  const composerProps = {
    isRunning: chat.turns.some(isRunning),
    surfaces: fileNames,
    requiredFiles: CALC_MODE_DEFS[calcMode].requiredFilesCount,
    filesLocked: isCalculating,
    onSend: chat.send,
    onStop: chat.stop,
    onFilesAdd: handleFilesAdd,
    onFileRemove: handleFileRemove,
  }

  const latticeMenu = (
    <LatticeMenu
      nt1={nt1} nt2={nt2} nt3={nt3}
      g1={g1} g2={g2}
      calculationMode={calcMode}
      onNt1Change={setNt1} onNt2Change={setNt2} onNt3Change={setNt3}
      onG1Change={setG1} onG2Change={setG2}
      onCalculationModeChange={handleCalcModeChange}
      onFilesAdd={handleFilesAdd}
      onFileRemove={handleFileRemove}
      fileNames={fileNames}
      calcMode={calcMode}
      modelColor={meshColor}
      setModelColor={setMeshColor}
      backgroundColor={backgroundColor}
      setBackgroundColor={setBackgroundColor}
      shadingMode={shadingMode}
      setShadingMode={setShadingMode}
      specularGray={specularGray}
      setSpecularGray={setSpecularGray}
      shininess={shininess}
      setShininess={setShininess}
      extrudeLength={extrudeLength}
      onExtrudeLengthChange={setExtrudeLength}
      tolerance={igsConversionTolerance}
      onToleranceChange={handleToleranceChange}
      />
  )
  const tileMenu = (
    <TileMenu
      tileType={tileType}
      sliderValues={tileSliderValues}
      previewObjGzB64={tilePreviewGzB64 ?? undefined}
      onTileTypeChange={handleTileTypeChange}
      onSliderChange={handleTileSliderChange}
      onSliderCommit={handleTileSliderCommit}
      onValidationChange={handleValidationChange}
      meshColor={meshColor}
      backgroundColor={backgroundColor}
      shadingMode={shadingMode}
      specularGray={specularGray}
      shininess={shininess}
    />
  )

  return (
    <div className={!isChatOn ? undefined : isChatStarted ? 'chat-layout is-working' : 'chat-layout'}>
      {/* Outside the wrapper below, so that the chat stays usable during a build. */}
      {isChatOn && isChatStarted && <ChatPanel {...composerProps} turns={chat.turns} onNewChat={handleNewChat} onDownload={downloadChatFile} />}
      <div ref={appContentRef} className={isChatOn ? 'chat-page' : undefined} style={isChatOn ? undefined : pageStyle}>
      <Banner onClick={() => navigate('/')}/>

      {/* ── Workspace ── */}
      {isChatOn && !isChatStarted ? (
        <ChatStart {...composerProps} error={errorMsg} onManual={() => { setIsManual(true); setShowSettings(true) }} />
      ) : (
      <div
        className={isChatOn ? 'chat-work' : undefined}
        style={isChatOn ? undefined : isNarrow ? { ...workspaceStyle, ...narrowWorkspaceStyle } : workspaceStyle}
      >

        {/* Left: LatticeMenu */}
        {!isChatOn && (
          <div style={isNarrow ? { ...leftPanelStyle, ...narrowLeftPanelStyle } : leftPanelStyle}>{latticeMenu}</div>
        )}

        {/* Centre: Toolbar + ViewerScene */}
        <div style={isNarrow && !isChatOn ? { ...centerStyle, ...narrowCenterStyle } : centerStyle}>
          <div style={isNarrow ? { ...toolbarRowStyle, flexWrap: 'wrap' } : toolbarRowStyle}>
            <Toolbar
              onCalculate={() => void handleCalculate(false)}
              cameraMode={cameraMode}
              isCalculating={isCalculating}
              canExport={!!downloadToken}
              onCameraModeChange={handleCameraModeChange}
              onExportObj={handleExportObj}
              onExportIgs={handleExportIgs}
            />
            {isChatOn && (
              <div className="chat-actions">
                <button type="button" className="chat-tool" aria-label="Undo" title="Undo" onClick={() => handleTravel('undo')}>
                  <IoArrowUndoOutline size={18} aria-hidden="true" />
                </button>
                <button type="button" className="chat-tool" aria-label="Redo" title="Redo" onClick={() => handleTravel('redo')}>
                  <IoArrowRedoOutline size={18} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="chat-tool"
                  aria-expanded={showSettings}
                  aria-controls="lattice-settings"
                  onClick={() => setShowSettings(isOpen => !isOpen)}
                >
                  <IoOptionsOutline size={18} aria-hidden="true" />Settings
                </button>
              </div>
            )}
          </div>

          {/* Error message */}
          {errorMsg && (
            <div style={errorStyle} role="alert">
              {errorMsg}
              <button
                type="button"
                aria-label="Dismiss error"
                onClick={() => setErrorMsg(null)}
                style={errorDismissStyle}
              >✕</button>
            </div>
          )}

          {/* Queue-busy message (site too busy to accept another calculation right now).
              role="status" (not "alert" like the error banner above): this is a
              "please retry later" state, read out politely once idle, not an
              urgent failure that should interrupt the screen reader immediately. */}
          {queueBusyMsg && (
            <div style={queueBusyStyle} role="status">
              {queueBusyMsg}
              <button
                type="button"
                aria-label="Dismiss"
                onClick={() => setQueueBusyMsg(null)}
                style={queueBusyDismissStyle}
              >✕</button>
            </div>
          )}

          <div style={isNarrow ? { ...viewerStyle, ...narrowViewerStyle, ...(isChatOn && narrowChatViewerStyle) } : viewerStyle}>
            <ViewerScene
              ref={viewerSceneRef}
              layers={displayedLayers}
              cameraMode={cameraMode}
              cameraResetKey={viewerResetKey}
              pendingCameraSnapshot={pendingCameraSnapshot}
              remountNonce={viewerRemountNonce}
              onFileDrop={handleViewerFileDrop}
              onAutoFitComplete={handleAutoFitComplete}
              meshColor={meshColor}
              backgroundColor={backgroundColor}
              shadingMode={shadingMode}
              specularGray={specularGray}
              shininess={shininess}
              showDropHint={showDropHint}
              hideEmptyPlaceholder={!!uploadedFile || !!uploadedFile2}
            />
          </div>
        </div>

        {/* Right: TileMenu, or with the chat on, both menus behind the Settings button.
            Hidden instead of unmounted, because TileMenu reports the validation errors. */}
        {isChatOn ? (
          <div id="lattice-settings" className="chat-settings" hidden={!showSettings}>{latticeMenu}{tileMenu}</div>
        ) : (
          <div style={isNarrow ? { ...rightPanelStyle, ...narrowRightPanelStyle } : rightPanelStyle}>{tileMenu}</div>
        )}
      </div>
      )}

      <Footer />
      </div>
      <CalculationOverlay
        isOpen={isCalculating}
        phase={overlayPhase}
        waitingText={queueWaitingLabel}
        workAreaOnly={isChatOn}
      />
    </div>
  )
}

/* ─── Styles ─── */

const pageStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  // A floor, not a hard ceiling: the page is free to grow taller and let
  // the browser scroll it when content genuinely needs more room than the
  // viewport has (e.g. a short window, or the side panels' own content).
  // The viewer itself is kept from ballooning not by capping the whole
  // page, but by workspaceStyle/leftPanelStyle/rightPanelStyle's
  // minHeight:0 below, which lets the side panels actually use their own
  // overflowY:auto + maxHeight:100% (see LatticeMenu/TileMenu) instead of
  // stretching the row — that stretching, not page-level overflow, was
  // what let the viewer grow and fail to shrink back after a zoom change.
  minHeight: '100vh',
  backgroundColor: 'var(--bg-primary)',
}

const workspaceStyle: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflow: 'hidden',
  display: 'flex',
  gap: 0,
  backgroundColor: '#e3e3e3',
  padding: 0,
  position: 'relative',
}

const leftPanelStyle: React.CSSProperties = {
  flexShrink: 0,
  minHeight: 0,
  padding: '20px 0 20px 20px',
}

const centerStyle: React.CSSProperties = {
  flex: 1,
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  padding: 20,
  minWidth: 0,
  minHeight: 0,
  overflow: 'hidden',
  // maxHeight: 395,
}

const toolbarRowStyle: React.CSSProperties = {
  display: 'flex',
  justifyContent: 'center',
}

const viewerStyle: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  borderRadius: 12,
  overflow: 'hidden',
}

const rightPanelStyle: React.CSSProperties = {
  flexShrink: 0,
  minHeight: 0,
  padding: '20px 20px 20px 0',
}

/* Narrow-screen overrides (merged over the base styles when isNarrow) */

// Narrow layout: LatticeMenu and TileMenu share the first row (wrapping onto
// separate rows if even that is too tight), and the full-width 3D scene
// always drops to the row below them.
const narrowWorkspaceStyle: React.CSSProperties = {
  flexWrap: 'wrap',
  justifyContent: 'center',
  alignItems: 'flex-start',
}

const narrowLeftPanelStyle: React.CSSProperties = {
  order: 0,
  padding: '12px 6px 0 12px',
  alignSelf: 'flex-start',
}

const narrowCenterStyle: React.CSSProperties = {
  order: 2,
  // Must override the base `flex: 1` (basis 0), which otherwise lets the
  // scene squeeze into the menus' row; a 100% basis forces its own row.
  flex: '0 0 100%',
  width: '100%',
  boxSizing: 'border-box',
  padding: 12,
}

// In column mode there is no flex height to fill, so give the canvas an explicit one.
const narrowViewerStyle: React.CSSProperties = {
  flex: 'none',
  height: '60vh',
  minHeight: 300,
}

// Leaves room for the conversation below the shape.
const narrowChatViewerStyle: React.CSSProperties = { height: '42vh', minHeight: 260 }

const narrowRightPanelStyle: React.CSSProperties = {
  order: 1,
  padding: '12px 12px 0 6px',
  alignSelf: 'flex-start',
}

const errorStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  padding: '8px 12px',
  backgroundColor: 'var(--status-error-bg)',
  borderRadius: 'var(--radius-card)',
  fontFamily: 'var(--font-body)',
  fontSize: 'var(--text-size-sm)',
  color: 'var(--text-error)',
}

const errorDismissStyle: React.CSSProperties = {
  background: 'none',
  border: 'none',
  cursor: 'pointer',
  color: 'var(--text-error)',
  fontSize: 12,
  padding: 0,
}

const queueBusyStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  padding: '8px 12px',
  backgroundColor: 'var(--status-warning-bg)',
  borderRadius: 'var(--radius-card)',
  fontFamily: 'var(--font-body)',
  fontSize: 'var(--text-size-sm)',
  color: 'var(--text-base)',
}

const queueBusyDismissStyle: React.CSSProperties = {
  background: 'none',
  border: 'none',
  cursor: 'pointer',
  color: 'var(--text-base)',
  fontSize: 12,
  padding: 0,
}

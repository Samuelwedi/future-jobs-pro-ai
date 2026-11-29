import React, { useState, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import {
  Box, Container, Typography, Paper, Slider, IconButton, Button,
  CircularProgress, Alert, Card, CardContent, Grid,
  Chip,
  FormControl, InputLabel, Select, MenuItem, Stack,
} from '@mui/material';
import {
  PlayArrow, Pause, SkipPrevious, SkipNext, Speed, Close,
} from '@mui/icons-material';
import { MapContainer, TileLayer, Polyline, Marker, Popup } from 'react-leaflet';
import 'leaflet/dist/leaflet.css';
import L from 'leaflet';
import { useNavigate, useLocation } from 'react-router-dom';
import { API_BASE } from '../services/api';
import { captureAuthSession, getAuthRevision } from '../services/authSession';

// Fix marker icons
delete (L.Icon.Default.prototype as any)._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon-2x.png',
  iconUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon.png',
  shadowUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-shadow.png',
});

interface GPSPoint {
  id: string;
  latitude: number;
  longitude: number;
  timestamp: string;
  accuracy: number | null;
  speed: number | null;
  altitude: number | null;
  heading: number | null;
  geofence_status: string;
  is_moving: boolean;
}

const EMPTY_POINTS: GPSPoint[] = [];
function subscribeToAuth(listener: () => void) {
  window.addEventListener('auth-session-changed', listener);
  return () => window.removeEventListener('auth-session-changed', listener);
}

export default function GPSPlayback() {
  const location = useLocation();
  const authRevision = useSyncExternalStore(subscribeToAuth, getAuthRevision);
  const token = localStorage.getItem('token') || '';
  const timeEntryId = typeof location.state?.timeEntryId === 'string' ? location.state.timeEntryId : '';
  if (!token) return <Alert severity="error">Sign in to view GPS trails.</Alert>;
  return <GPSPlaybackSession key={JSON.stringify([authRevision, location.key, timeEntryId])}
    token={token} timeEntryId={timeEntryId} authRevision={authRevision} />;
}

function GPSPlaybackSession({ token, timeEntryId, authRevision }: { token: string; timeEntryId: string; authRevision: number }) {
  const navigate = useNavigate();
  const [currentIndex, setCurrentIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const [mapCenter, setMapCenter] = useState<[number, number]>([45.4215, -75.6972]);
  const [mapZoom, setMapZoom] = useState(15);
  const [showDetails, setShowDetails] = useState(false);
  const [selectedTimeEntryId, setSelectedTimeEntryId] = useState(timeEntryId);
  const [selectedUserId, setSelectedUserId] = useState('');
  const [retry, setRetry] = useState(0);
  const scope = useMemo(() => ({ selectedTimeEntryId, selectedUserId, retry }), [selectedTimeEntryId, selectedUserId, retry]);
  type View =
    | { scope: typeof scope; kind: 'error' }
    | { scope: typeof scope; kind: 'trail'; points: GPSPoint[] }
    | { scope: typeof scope; kind: 'history'; employees: any[]; history: any[] };
  const [result, setResult] = useState<View | null>(null);
  const view = result?.scope === scope ? result : null;
  const points = view?.kind === 'trail' ? view.points : EMPTY_POINTS;
  const employees = view?.kind === 'history' ? view.employees : [];
  const history = view?.kind === 'history' ? view.history : [];
  const playbackInterval = useRef<ReturnType<typeof setInterval> | null>(null);
  const mapRef = useRef<any>(null);
  const speedOptions = [0.5, 1, 2, 4];

  useLayoutEffect(() => {
    if (getAuthRevision() !== authRevision) return;
    const controller = new AbortController();
    const session = captureAuthSession();
    const current = () => !controller.signal.aborted && session.isCurrent();
    const options: RequestInit = { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: controller.signal };
    clearPlaybackTimer();
    setIsPlaying(false);
    setCurrentIndex(0);
    setResult(null);
    async function load() {
      try {
        if (scope.selectedTimeEntryId) {
          const res = await fetch(`${API_BASE}/api/gps/trail/${encodeURIComponent(scope.selectedTimeEntryId)}`, options);
          if (!res.ok) throw new Error('Trail rejected');
          const data = await res.json();
          if (!current()) return;
          if (data?.success !== true || !Array.isArray(data.trail?.points)) throw new Error('Invalid trail');
          const trail: GPSPoint[] = data.trail.points;
          if (trail.length) setMapCenter([trail[0].latitude, trail[0].longitude]);
          setResult({ scope, kind: 'trail', points: trail });
          return;
        }
        const end = new Date(), start = new Date(end.getTime() - 30 * 86400000);
        const employee = scope.selectedUserId ? `&userId=${encodeURIComponent(scope.selectedUserId)}` : '';
        const [peopleResponse, historyResponse] = await Promise.all([
          fetch(`${API_BASE}/api/gps/employees`, options),
          fetch(`${API_BASE}/api/gps/history?start=${encodeURIComponent(start.toISOString())}&end=${encodeURIComponent(end.toISOString())}${employee}`, options),
        ]);
        if (!peopleResponse.ok || !historyResponse.ok) throw new Error('History rejected');
        const [people, items] = await Promise.all([peopleResponse.json(), historyResponse.json()]);
        if (!current()) return;
        if (!Array.isArray(people?.employees) || !Array.isArray(items?.history)) throw new Error('Invalid history');
        setResult({ scope, kind: 'history', employees: people.employees, history: items.history });
      } catch {
        if (current()) setResult({ scope, kind: 'error' });
      }
    }
    void load();
    return () => { controller.abort(); clearPlaybackTimer(); };
  }, [scope, token, authRevision]);

  const animateToPoint = (index: number) => {
    const point = points[index];
    if (!point) return;
    setMapCenter([point.latitude, point.longitude]);
  };

  const togglePlay = () => {
    if (isPlaying) pausePlayback();
    else startPlayback();
  };

  const clearPlaybackTimer = () => {
    if (playbackInterval.current !== null) {
      clearInterval(playbackInterval.current);
      playbackInterval.current = null;
    }
  };

  const startPlayback = (speed = playbackSpeed, restartAtEnd = true) => {
    clearPlaybackTimer();
    if (restartAtEnd && currentIndex >= points.length - 1) setCurrentIndex(0);
    setIsPlaying(true);
    const timer = setInterval(() => {
      if (playbackInterval.current !== timer) return;
      setCurrentIndex((prev) => {
        if (playbackInterval.current !== timer) return prev;
        const next = prev + 1;
        if (next >= points.length) {
          pausePlayback();
          return prev;
        }
        animateToPoint(next);
        return next;
      });
    }, 1000 / speed);
    playbackInterval.current = timer;
  };

  const pausePlayback = () => {
    setIsPlaying(false);
    clearPlaybackTimer();
  };

  const stepForward = () => {
    if (currentIndex < points.length - 1) {
      const next = currentIndex + 1;
      setCurrentIndex(next);
      animateToPoint(next);
    }
  };

  const stepBackward = () => {
    if (currentIndex > 0) {
      const prev = currentIndex - 1;
      setCurrentIndex(prev);
      animateToPoint(prev);
    }
  };

  const changeSpeed = () => {
    const currentIdx = speedOptions.indexOf(playbackSpeed);
    const nextIdx = (currentIdx + 1) % speedOptions.length;
    const nextSpeed = speedOptions[nextIdx];
    setPlaybackSpeed(nextSpeed);
    if (isPlaying) startPlayback(nextSpeed, false);
  };

  const handleSliderChange = (_: any, value: number | number[]) => {
    const idx = value as number;
    if (idx !== currentIndex) {
      setCurrentIndex(idx);
      animateToPoint(idx);
      if (isPlaying) pausePlayback();
    }
  };

  const currentPoint = points[currentIndex] || points[0];
  // Cursor movement changes the marker, not the loaded trail geometry.
  const trailGeometry = useMemo(() => ({
    positions: points.map(({ latitude, longitude }): [number, number] => [latitude, longitude]),
    totalDistance: points.length > 1 ? calculateTotalDistance(points) : 0,
  }), [points]);

  if (!view) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '70vh' }}>
        <CircularProgress sx={{ color: '#00D4FF' }} />
      </Box>
    );
  }

  if (view.kind === 'error') {
    return <Container maxWidth="lg" sx={{ py: 4 }}>
      <Alert severity="error">{selectedTimeEntryId ? 'Could not load GPS trail.' : 'Could not load GPS history.'}</Alert>
      <Button onClick={() => setRetry(previous => previous + 1)}>Retry</Button>
      {selectedTimeEntryId && <Button onClick={() => setSelectedTimeEntryId('')}>Choose another shift</Button>}
    </Container>;
  }

  if (!selectedTimeEntryId) {
    return <Container maxWidth="lg" sx={{py:4}}><Typography variant="h4" color="white" fontWeight={900}>GPS trail history</Typography><Typography color="text.secondary" sx={{mb:3}}>Select an employee, then choose a recorded shift.</Typography>
      <FormControl fullWidth sx={{mb:2}}><InputLabel>Employee</InputLabel><Select value={selectedUserId} label="Employee" onChange={e=>setSelectedUserId(String(e.target.value))}><MenuItem value="">All employees</MenuItem>{employees.map(employee=><MenuItem key={employee.id} value={employee.id}>{employee.first_name} {employee.last_name}</MenuItem>)}</Select></FormControl>
      <Stack spacing={1}>{history.map(item=><Paper key={item.time_entry_id} onClick={()=>setSelectedTimeEntryId(item.time_entry_id)} sx={{p:2,bgcolor:'#151B23',border:'1px solid #303846',cursor:'pointer'}}><Typography color="white" fontWeight={800}>{item.first_name} {item.last_name}</Typography><Typography color="#00D4FF">{item.project_name||'Unassigned project'}</Typography><Typography color="text.secondary">{new Date(item.clock_in).toLocaleString()} · {item.point_count} GPS points</Typography></Paper>)}{!history.length&&<Alert severity="info">No GPS trails match this employee in the last 30 days.</Alert>}</Stack></Container>;
  }

  if (points.length === 0) {
    return (
      <Container maxWidth="xl" sx={{ py: 4 }}>
        <Alert severity="info">No GPS data available for this shift.</Alert>
        <Button variant="contained" onClick={() => setSelectedTimeEntryId('')} sx={{ mt: 2, bgcolor: '#00D4FF', color: '#0A0A0A' }}>
          Choose another shift
        </Button>
      </Container>
    );
  }

  return (
    <Container maxWidth="xl" sx={{ py: 4 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', mb: 3 }}>
        <IconButton aria-label="Close GPS replay" onClick={() => timeEntryId?navigate(-1):setSelectedTimeEntryId('')} sx={{ color: '#FFF' }}>
          <Close />
        </IconButton>
        <Typography variant="h5" sx={{ color: '#FFF', fontWeight: 'bold', ml: 1 }}>
          GPS Playback
        </Typography>
        <Box sx={{ flex: 1 }} />
        <Chip label={`${points.length} points`} sx={{ bgcolor: '#333', color: '#FFF' }} />
        <Chip label={`${trailGeometry.totalDistance.toFixed(2)} km`} sx={{ bgcolor: '#333', color: '#FFF', ml: 1 }} />
      </Box>

      <Paper sx={{ height: 450, bgcolor: '#1A1A1A', border: '1px solid #333', position: 'relative' }}>
        <MapContainer key={selectedTimeEntryId} center={mapCenter} zoom={mapZoom} style={{ height: '100%', width: '100%' }} ref={mapRef}>
          <TileLayer
            attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
            url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
          />
          {points.length > 1 && (
            <Polyline
              positions={trailGeometry.positions}
              color="#00D4FF"
              weight={3}
              dashArray="5,5"
            />
          )}
          {currentPoint && (
            <Marker position={[currentPoint.latitude, currentPoint.longitude]}>
              <Popup>
                <strong>Point {currentIndex + 1}/{points.length}</strong><br />
                {new Date(currentPoint.timestamp).toLocaleString()}
              </Popup>
            </Marker>
          )}
        </MapContainer>
        <Box sx={{ position: 'absolute', top: 10, right: 10, bgcolor: 'rgba(0,0,0,0.7)', px: 2, py: 1, borderRadius: 1 }}>
          <Typography variant="body2" sx={{ color: '#FFF' }}>
            {currentIndex + 1} / {points.length}
          </Typography>
        </Box>
      </Paper>

      <Paper sx={{ p: 3, bgcolor: '#1A1A1A', border: '1px solid #333', mt: 3 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          <IconButton onClick={stepBackward} sx={{ color: '#FFF' }}>
            <SkipPrevious />
          </IconButton>
          <IconButton onClick={togglePlay} sx={{ bgcolor: '#00D4FF', color: '#0A0A0A', width: 48, height: 48 }}>
            {isPlaying ? <Pause /> : <PlayArrow />}
          </IconButton>
          <IconButton onClick={stepForward} sx={{ color: '#FFF' }}>
            <SkipNext />
          </IconButton>
          <IconButton onClick={changeSpeed} sx={{ color: '#00D4FF' }}>
            <Speed />
          </IconButton>
          <Typography variant="body2" sx={{ color: '#00D4FF', minWidth: 40 }}>
            {playbackSpeed}x
          </Typography>
          <Box sx={{ flex: 1, mx: 2 }}>
            <Slider
              value={currentIndex}
              min={0}
              max={points.length - 1}
              step={1}
              onChange={handleSliderChange}
              sx={{ color: '#00D4FF' }}
            />
          </Box>
        </Box>

        {currentPoint && (
          <Box sx={{ mt: 2 }}>
            <Typography variant="body2" sx={{ color: '#888' }}>
              Time: {new Date(currentPoint.timestamp).toLocaleString()}
            </Typography>
            <Typography variant="body2" sx={{ color: '#888' }}>
              Coordinates: {currentPoint.latitude.toFixed(6)}, {currentPoint.longitude.toFixed(6)}
            </Typography>
            <Typography variant="body2" sx={{ color: '#888' }}>
              Accuracy: {currentPoint.accuracy ? `${currentPoint.accuracy}m` : 'N/A'}
            </Typography>
            <Typography variant="body2" sx={{ color: '#888' }}>
              Speed: {currentPoint.speed ? `${(currentPoint.speed * 3.6).toFixed(1)} km/h` : 'N/A'}
            </Typography>
            <Typography variant="body2" sx={{ color: '#888' }}>
              Geofence: {currentPoint.geofence_status || 'unknown'}
            </Typography>
            <Typography variant="body2" sx={{ color: '#888' }}>
              Moving: {currentPoint.is_moving ? '🚶 Yes' : '🛑 No'}
            </Typography>
          </Box>
        )}
      </Paper>
    </Container>
  );
}

// Helper function to calculate total distance (in km)
function calculateTotalDistance(points: GPSPoint[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const R = 6371;
    const lat1 = points[i-1].latitude, lon1 = points[i-1].longitude;
    const lat2 = points[i].latitude, lon2 = points[i].longitude;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a =
      Math.sin(dLat/2) * Math.sin(dLat/2) +
      Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
      Math.sin(dLon/2) * Math.sin(dLon/2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
    total += R * c;
  }
  return total;
}

# Tukyr notification sound. Builds the whole sound from the three MP3s in this
# folder and writes notification.wav and notification.mp3 beside them.
import numpy as np,subprocess
from scipy.signal import butter,sosfilt,sosfiltfilt,resample_poly,fftconvolve,hilbert
from scipy.ndimage import gaussian_filter1d
s=96000          # internal render rate
DUR=.83          # seconds
GAP=.173         # onset of the second note

# ---- "too": the low, rounded hoot (G4) -------------------------------------
N1=dict(second=False,d=.187,
 g1=.5,           # fundamental level; low values spare phone speakers
 g2=.41,r2=6.5,   # octave partial gain / decay per second
 g3=.10,r3=7,     # third harmonic
 g4=.03,r4=9,     # fourth harmonic
 damp=.04,        # how much of the harmonics survives the "k" stop
 lock_end=.187,lock_len=.12,
 depth=.8,        # how much of the owl's pitch movement is kept
 droop=70,droop_at=.07,droop_len=.10, # the hoot's falling tail: cents, start, length
 att=.022,        # body attack seconds
 att_h=.022,att_2=.020, # harmonic attacks, soft like the body
 shim=0,          # 0: octave partial follows the hoot's pitch
 g_tex=.14,       # owl breath texture
 shim_ms=40,      # smoothing of the bell's phase motion
 g_hit=.15,       # wooden tap
 g_gl=.025,r_gl=16,g_air=.005)
# ---- "keer": the struck bell (C5) ------------------------------------------
N2=dict(second=True,
 g1=.5,           # fundamental level
 att=.010,        # attack seconds
 owl=.25,         # owl loudness contour in the body
 fast=.28,r_fast=16,r_body=6.0,  # strike share and decay, ring decay
 g2=.42,r2=8,     # octave partial
 g3=.13,r3=11,    # third harmonic
 g4=.07,r4=13,    # fourth harmonic
 lock_end=.14,lock_len=.09,      # pitch settles by 140 ms
 depth=.56,droop=0,att_h=.014,att_2=.008,
 shim=1,          # 1: octave partial keeps the bell's slow motion
 g_tex=.108,
 shim_ms=40,      # keeps the bell's 28 Hz flutter out of the ring
 g_hit=.17,       # wooden tap
 g_gl=.045,r_gl=12,# bell glint near 2.6 kHz
 g_air=.005)
# ---- mix and master ----------------------------------------------------------
G_B=1.15         # second note level
WIDTH=1.5        # stereo ambience
DRIVE=.40        # saturation
HP=110           # high-pass, Hz
FADE=.16         # end fade, seconds
GLINT=5.0        # glint pitch as a multiple of the note; 5 is an exact harmonic
PEAK=.5179       # output peak, -5.71 dBFS
MP3_KBPS=192

def contour(a,d):
 win=np.hanning(round(s*d))
 return np.sqrt(np.maximum(fftconvolve(a*a,win/win.sum(),'same'),0))
def read(name):
 return np.frombuffer(subprocess.check_output(['ffmpeg','-v','error','-i',name,'-ac','1','-af','aresample=96000:resampler=soxr:precision=28','-f','f32le','-']),dtype='<f4').astype(float)
x,w,b=map(read,['owl.mp3','wood.mp3','bell.mp3'])
def band(a,l,h):return sosfiltfilt(butter(3,[l,h],fs=s,btype='bandpass',output='sos'),a)
def ease(t):return .5-.5*np.cos(np.pi*np.clip(t,0,1))
def norm(a):return a/max(abs(a))
def pick(a,t):
 j=(t*s).clip(0,len(a)-1); k=j.astype(int);f=j-k
 out=np.zeros_like(t)
 for d in range(-11,13):
  out+=a[(k+d).clip(0,len(a)-1)]*np.sinc(f-d)*np.sinc((f-d)/12)
 return out
t=np.arange(round(DUR*s))/s
u=t-GAP
def soften(x,ms):
 return np.interp(t,t[::48],gaussian_filter1d(x[::48],ms*2))

def note(v,n,start,rate,P):
 sec=P['second']
 # Pitch: the owl supplies the opening inflection, then the note locks to n.
 o=pick(x,start+rate*v)
 f=hilbert(band(o,.72*n,1.24*n))
 p=np.unwrap(np.angle(f))
 idx=np.searchsorted(v,.052)
 center=p[idx]+(v-v[idx])*2*np.pi*n
 drift=soften(p-center,13)
 lock=ease((P['lock_end']-v)/P['lock_len'])
 q=center+P['depth']*np.cumsum(np.diff(drift,prepend=drift[0])*lock)
 if P['droop']:
  # An owl's hoot falls in pitch as it dies away.
  cents=-P['droop']*ease((v-P['droop_at'])/P['droop_len'])**1.5
  q=q+2*np.pi*n*np.cumsum(2**(cents/1200)-1)/s
 env=norm(soften(abs(f),12))
 if sec:
  # Bell: a fast strike component over one continuous exponential ring.
  amp=(1-P['owl']+P['owl']*env)*ease(v/P['att'])*(P['fast']*np.exp(-P['r_fast']*v)+(1-P['fast'])*np.exp(-P['r_body']*v))
  body=P['g1']*amp*np.cos(q)
 else:
  # Hoot: soft attack, short plateau, damped release.
  amp=(.72+.28*env)*ease(v/P['att'])*ease((P['d']-v)/.09)*np.exp(-v*4.5)
  sustain=.042*ease((v-.063)/.099)*np.exp(-np.logaddexp(0,(v-.157)/.022)*.022*22)
  body=P['g1']*(amp+sustain)*np.cos(q)
 texture=norm(band(o,1.54*n,5000))*amp
 texture=.82*band(texture,1.45*n,1980)+.18*texture
 # Wood: the tap's strongest resonance follows the pitch.
 knock=pick(band(w,1420,2700),.154+v*n/520)
 color=norm(soften(abs(hilbert(knock)),3.1))*ease(v/.005)*ease((.095-v)/.05)
 wood=color*np.cos(4*q+.4)
 # Harmonics 3 and 4 carry the pitch on speakers that cannot play the fundamental.
 on=ease(v/P['att_h'])
 h3=(.85+.15*env)*on*np.exp(-v*P['r3'])*np.cos(3*q+.85)
 h4=on*np.exp(-v*P['r4'])*np.cos(4*q+.4)
 # Octave partial: phase-locked to the body, with only the bell's slow motion kept.
 m=hilbert(pick(band(b,1170,1470),.38+v*2*n/1310))
 menv=norm(soften(abs(m),28))
 ringphase=np.unwrap(np.angle(m))
 offset=ringphase[idx]-2*q[idx]
 delta=soften(ringphase-2*q-offset,P['shim_ms'])
 theta=2*q+.74+P['shim']*np.cumsum(np.diff(delta,prepend=delta[0])*(.09+.91*ease((v-.085)/.13)))
 bell=(.91+.09*menv)*np.cos(theta)*ease(v/P['att_2'])*np.exp(-P['r2']*v)
 if not sec:
  # The first note's harmonics stop with its body, so the bell rings alone.
  damp=P['damp']+(1-P['damp'])*ease((P['d']+.03-v)/.11)
  bell*=damp;h3*=damp;h4*=damp
 hit=norm(pick(band(w,410,8300),.154+v*n/520))*ease(v/.006)*ease((.092-v)/.052)
 hit=hit-.68*band(hit,2.92*n,5.22*n)
 hit=.73*band(hit,360,1750)+.27*hit
 hit*=1-.21*ease((v-.024)/.032)
 hit=hit/(1+.56*contour(hit,.009))
 glint=norm(pick(band(b,3330,3950),.37+v*n*GLINT/3621))*ease(v/.01)*np.exp(-P['r_gl']*v)
 air=norm(pick(band(b,6200,7300),.305+v*n/610))*ease(v/.014)*np.exp(-20*v)
 return body+P['g_tex']*texture+P['g2']*bell+P['g_hit']*hit+P['g_gl']*glint+P['g_air']*air+.061*wood+P['g3']*h3+P['g4']*h4

dry=note(t,392,2.388,1.11,N1)+G_B*note(u,523.25,1.443,1.45,N2)
def room(seed):
 h=band(np.random.default_rng(seed).normal(size=len(t)),300,5200)*ease((t-.008)/.021)*np.exp(-t/.053)
 return fftconvolve(h/np.linalg.norm(h),dry)[:len(t)]
mid=dry+.036*room(37)
side=.042*band(room(68),510,5200)*(.35+.65*ease((t-.008)/.059))
side+=.029*band(room(207),790,4050)*ease((u-.065)/.14)
side*=WIDTH
z=np.column_stack((mid+side,mid-side))
z=np.tanh(DRIVE*z)
z=sosfilt(butter(2,HP,'hp',fs=s,output='sos'),z,axis=0)
z*=(ease(t/.0015)*ease((DUR-t)/FADE))[:,None]
z=resample_poly(z,1,2,axis=0,window=('kaiser',12))
z=z/np.max(abs(z))*PEAK
print(z.std(),np.corrcoef(z.T)[0,1])
raw=['ffmpeg','-v','error','-y','-f','f64le','-ar','48000','-ac','2','-i','-']
subprocess.run(raw+['-c:a','pcm_s24le','notification.wav'],input=z.tobytes(),check=True)
subprocess.run(raw+['-c:a','libmp3lame','-b:a',f'{MP3_KBPS}k','-map_metadata','-1','-fflags','+bitexact','-flags:a','+bitexact','notification.mp3'],input=z.tobytes(),check=True)

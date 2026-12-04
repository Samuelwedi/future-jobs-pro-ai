import { verifyToken } from '../utils/auth';
import express, { Request, Response } from 'express';
import multer from 'multer';
import { v2 as cloudinary } from 'cloudinary';
import { Readable } from 'stream';
import { employeeCompensation } from '../services/employeeCompensation';
import { chatFileType } from '../services/chatFiles';
import { pool } from '../config/database';
import { readDisplayScope, readDisplayChange, readOwnDisplayIdentity, changeOwnDisplayIdentity, DisplayIdentityError } from '../services/displayIdentity';

// Visibility is based on the current database role, never a stale token claim.
function visibleProfile(row: any) {
  if (!row) return row;
  const { sin, date_of_birth, ...profile } = row;
  return ['boss', 'manager'].includes(String(row.role).toLowerCase())
    ? { ...profile, sin, date_of_birth } : profile;
}

const router = express.Router();
router.use(async(req,res,next)=>{try{const id=verifyToken(req).id;const active=await pool.query('SELECT id FROM users WHERE id=$1 AND COALESCE(is_active,TRUE)=TRUE',[id]);if(!active.rowCount)return res.status(401).json({success:false,message:'This account is inactive'});next();}catch{res.status(401).json({success:false,message:'Sign in to view your profile'});}});

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// Until the private migration and end-to-end acceptance, this endpoint stays
// off by default and does not query the preview table.
const ownDisplayRoute = (write: boolean) => async (req: Request, res: Response) => {
  res.set('Cache-Control','private, no-store');
  if (process.env.DISPLAY_PROFILE_ENABLED !== 'true') return res.status(404).json({success:false,code:'DISPLAY_PROFILE_DISABLED'});
  try {
    const decoded = verifyToken(req);
    const actor = { ...decoded, requestCompanyId: res.locals.subscriptionActor?.companyId };
    const scope = write ? null : readDisplayScope(req.query);
    const profile = scope ? await readOwnDisplayIdentity(actor,scope)
      : await changeOwnDisplayIdentity(actor,readDisplayChange(req.body));
    return res.json({success:true,profile});
  } catch (error) {
    if (error instanceof DisplayIdentityError) return res.status(error.status).json({success:false,code:error.code});
    return res.status(503).json({success:false,code:'DISPLAY_PROFILE_UNAVAILABLE'});
  }
};
router.get('/me/display-profile', ownDisplayRoute(false));
router.put('/me/display-profile', ownDisplayRoute(true));

// ─── GET /api/users/company ──────────────────────────────────────
router.get('/company', async (req: Request, res: Response) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer '))
      return res.status(401).json({ success: false, message: 'Not authenticated' });
    
    const decoded = verifyToken(req);
    const userRes = await pool.query('SELECT company_id FROM users WHERE id = $1', [decoded.id]);
    if (userRes.rows.length === 0) return res.status(404).json({ success: false, message: 'User not found' });
    
    const companyId = userRes.rows[0].company_id;
    if (!companyId) return res.status(401).json({ success: false, message: 'Not authenticated' });

    if (req.query.chatPresentation === '1') {
      res.set('Cache-Control', 'private, no-store');
      if (process.env.DISPLAY_PROFILE_ENABLED === 'true' && process.env.DISPLAY_PROFILE_CHAT_ENABLED === 'true') {
        try {
          const picker = await pool.query(`SELECT u.id, u.first_name, u.last_name, u.role, u.profile_pic, p.display_name
            FROM users requester JOIN users u ON u.company_id=requester.company_id
            LEFT JOIN user_display_profiles p ON p.user_id=u.id AND p.company_id=u.company_id
            WHERE requester.id=$1 AND requester.company_id=$2::uuid
              AND ($3::uuid IS NULL OR requester.company_id=$3::uuid)
              AND COALESCE(requester.is_active,TRUE)=TRUE AND COALESCE(u.is_active,TRUE)=TRUE
            ORDER BY u.first_name,u.id`, [decoded.id,companyId,decoded.companyId ?? null]);
          if (!picker.rows.length) return res.status(403).json({success:false,message:'Company access changed'});
          return res.json({success:true, chatPresentation:true, users:picker.rows});
        } catch (error: any) {
          if (error?.code !== '42P01' || !String(error.message).includes('user_display_profiles')) throw error;
        }
      }
    }

    // ✅ Select only columns that exist
    const result = await pool.query(
      `SELECT id, first_name, last_name, email, role, profile_pic
       FROM users
       WHERE company_id = $1
         AND COALESCE(is_active,TRUE)=TRUE
       ORDER BY first_name`,
      [companyId]
    );
    res.json({ success: true, users: result.rows });
  } catch (error) {
    console.error('Error fetching company users:', error);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

// ─── GET /api/users/company/:companyId ──────────────────────────
router.get('/company/:companyId', async (req: Request, res: Response) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer '))
      return res.status(401).json({ success: false, message: 'Not authenticated' });
    
    const decoded = verifyToken(req);

    const userRes = await pool.query('SELECT company_id FROM users WHERE id = $1', [decoded.id]);
    if (userRes.rows.length === 0) return res.status(404).json({ success: false, message: 'User not found' });
    if (userRes.rows[0].company_id !== req.params.companyId)
      return res.status(403).json({ success: false, message: 'Forbidden' });

    const result = await pool.query(
      `SELECT id, email, role, full_name, first_name, last_name, profile_pic
       FROM users WHERE company_id = $1`,
      [req.params.companyId]
    );
    res.set('Cache-Control', 'no-store').json({ success: true, users: result.rows });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ─── PUT /api/users/profile ──────────────────────────────────────
router.put('/profile', async (req: Request, res: Response) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer '))
      return res.status(401).json({ success: false, message: 'Not authenticated' });
    
    const decoded = verifyToken(req);

    const { firstName, lastName, sin, dateOfBirth } = req.body;

    const updates: string[] = [];
    const values: any[] = [];
    let paramCounter = 1;

    if (firstName) {
      updates.push(`first_name = $${paramCounter++}`);
      values.push(firstName);
    }
    if (lastName) {
      updates.push(`last_name = $${paramCounter++}`);
      values.push(lastName);
    }
    if (firstName && lastName) {
      updates.push(`full_name = $${paramCounter++}`);
      values.push(`${firstName} ${lastName}`);
    }
    if (sin != null && String(sin).trim() !== '') {
      updates.push(`sin = $${paramCounter++}`);
      values.push(sin);
    }
    if (dateOfBirth != null && String(dateOfBirth).trim() !== '') {
      updates.push(`date_of_birth = $${paramCounter++}`);
      values.push(dateOfBirth);
    }

    if (updates.length === 0) {
      return res.status(400).json({ success: false, message: 'No fields to update' });
    }

    values.push(decoded.id);
    const query = `
      UPDATE users
      SET ${updates.join(', ')}
      WHERE id = $${paramCounter} AND COALESCE(is_active,TRUE)=TRUE
      RETURNING first_name, last_name, full_name, role, sin, date_of_birth
    `;

    const result = await pool.query(query, values);
    res.set('Cache-Control', 'no-store').json({ success: true, user: visibleProfile(result.rows[0]) });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Unable to update profile' });
  }
});

// ─── PUT /api/users/:id/tax-info ────────────────────────────────
router.put('/:id/tax-info', async (req: Request, res: Response) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer '))
      return res.status(401).json({ success: false, message: 'Not authenticated' });
    
    const decoded = verifyToken(req);
    const { id } = req.params;

    // Company membership alone does not authorize changing another person's tax data.
    // Managers use the existing, role-checked company-admin tax endpoint.
    if (String(id) !== String(decoded.id))
      return res.status(403).json({ success: false, message: 'Forbidden' });

    const { sin, dateOfBirth } = req.body;
    const result = await pool.query(
      `UPDATE users SET sin = COALESCE($1, sin), date_of_birth = COALESCE($2, date_of_birth)
       WHERE id = $3 AND COALESCE(is_active,TRUE)=TRUE`,
      [sin, dateOfBirth, id]
    );
    if (!result.rowCount) return res.status(403).json({ success: false, message: 'Forbidden' });
    res.set('Cache-Control', 'no-store').json({ success: true, message: 'Tax info updated' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: 'Unable to update tax information' });
  }
});

// ─── POST /api/users/profile-pic ──────────────────────────────────
router.post('/profile-pic', upload.single('photo'), async (req: Request, res: Response) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer '))
      return res.status(401).json({ success: false, message: 'Not authenticated' });
    
    const decoded = verifyToken(req);
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No file uploaded' });
    }

    const mime=chatFileType(req.file.originalname,req.file.buffer);
    if(!mime.startsWith('image/'))return res.status(400).json({success:false,message:'Choose a JPG, PNG or WebP photo'});
    const uploadResult: any = await new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        { folder: `future-jobs-pro-ai/profile/${decoded.id}` },
        (error, result) => {
          if (error) reject(error);
          else resolve(result);
        }
      );
      const readable = Readable.from(req.file!.buffer);
      readable.pipe(uploadStream);
    });

    const profilePicUrl = uploadResult.secure_url;
    await pool.query('UPDATE users SET profile_pic = $1 WHERE id = $2', [profilePicUrl, decoded.id]);

    res.json({ success: true, profilePic: profilePicUrl });
  } catch (error: any) {
    console.error('Profile pic upload error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ─── GET /api/users/me ────────────────────────────────────────────
router.get('/me', async (req: Request, res: Response) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer '))
      return res.status(401).json({ success: false, message: 'Not authenticated' });
    
    const decoded = verifyToken(req);
    const result = await pool.query(
      `SELECT id, email, first_name, last_name, full_name, role, company_id, profile_pic,
              sin, date_of_birth
       FROM users WHERE id = $1 AND COALESCE(is_active,TRUE)=TRUE`,
      [decoded.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }
    const compensation=await employeeCompensation(decoded.id);
    res.set('Cache-Control','no-store').json({ success: true, user: {...visibleProfile(result.rows[0]),...compensation} });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;

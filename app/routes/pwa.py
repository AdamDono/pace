"""
Progressive Web App (PWA) & Student-Only Offline Support Routes.

- /manifest.webmanifest : Web App Manifest opening installed app straight to /login?source=pwa
- /sw.js                : Root-scoped Service Worker with strict student-only offline caching
- /offline              : Offline fallback page
- /api/pwa/sync-status  : Lightweight auth + fresh CSRF token endpoint for 2-step offline sync
- /api/pwa/offline-manifest : Student-only list of enrolled course pages, images, PDFs & rolling Wi-Fi videos
                              (NEVER includes quiz answer keys or staff/admin data)
"""

import os
import re
from flask import Blueprint, jsonify, make_response, render_template, send_from_directory, current_app, url_for
from flask_login import current_user, login_required
from flask_wtf.csrf import generate_csrf

pwa_bp = Blueprint('pwa', __name__)

IMG_SRC_RE = re.compile(r'<img[^>]+src=["\']([^"\']+)["\']', re.IGNORECASE)
VIDEO_EXTS = ('.mp4', '.webm', '.mov')
IMAGE_PDF_EXTS = ('.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.pdf')


def _normalize_media_url(path_or_url):
    if not path_or_url:
        return None
    s = str(path_or_url).strip()
    if not s:
        return None
    if s.startswith('http://') or s.startswith('https://') or s.startswith('/'):
        return s
    return f"/static/uploads/{s}"


def _is_cacheable_direct_video(url):
    if not url:
        return False
    low = url.lower()
    if 'youtube.com' in low or 'youtu.be' in low or 'vimeo.com' in low:
        return False
    if any(low.split('?')[0].endswith(ext) for ext in VIDEO_EXTS):
        return True
    if 'cloudinary.com' in low and '/video/' in low:
        return True
    return False


@pwa_bp.route('/manifest.webmanifest')
def manifest():
    data = {
        "name": "Pace Academy",
        "short_name": "Pace Academy",
        "description": "Learn accredited digital skills and complete courses offline — Pace Academy Learner App.",
        "id": "/login?source=pwa",
        "start_url": "/login?source=pwa",
        "scope": "/",
        "display": "standalone",
        "orientation": "portrait-primary",
        "background_color": "#ffffff",
        "theme_color": "#2563eb",
        "categories": ["education", "productivity"],
        "icons": [
            {
                "src": "/static/icons/icon-192.png",
                "sizes": "192x192",
                "type": "image/png",
                "purpose": "any"
            },
            {
                "src": "/static/icons/icon-512.png",
                "sizes": "512x512",
                "type": "image/png",
                "purpose": "any"
            },
            {
                "src": "/static/icons/icon-maskable-512.png",
                "sizes": "512x512",
                "type": "image/png",
                "purpose": "maskable"
            }
        ],
        "shortcuts": [
            {
                "name": "My Dashboard",
                "short_name": "Dashboard",
                "url": "/student/dashboard",
                "icons": [{"src": "/static/icons/icon-192.png", "sizes": "192x192"}]
            },
            {
                "name": "My Assignments",
                "short_name": "Assignments",
                "url": "/student/assignments",
                "icons": [{"src": "/static/icons/icon-192.png", "sizes": "192x192"}]
            }
        ]
    }
    resp = make_response(jsonify(data))
    resp.headers['Content-Type'] = 'application/manifest+json'
    resp.headers['Cache-Control'] = 'public, max-age=3600'
    return resp


@pwa_bp.route('/sw.js')
def service_worker():
    static_dir = os.path.join(current_app.root_path, 'static')
    resp = make_response(send_from_directory(static_dir, 'sw.js'))
    resp.headers['Content-Type'] = 'application/javascript; charset=utf-8'
    resp.headers['Service-Worker-Allowed'] = '/'
    resp.headers['Cache-Control'] = 'no-cache, no-store, must-revalidate'
    return resp


@pwa_bp.route('/offline')
def offline_page():
    return render_template('pwa/offline.html')


@pwa_bp.route('/api/pwa/sync-status', methods=['GET'])
def sync_status():
    """
    2-step zero-data-loss sync handshake.
    Never redirects so the offline client can cleanly verify authentication and fetch a fresh CSRF token.
    """
    if current_user and current_user.is_authenticated:
        is_student = current_user.role == 'student'
        return jsonify({
            'authenticated': True,
            'user_id': current_user.id,
            'role': current_user.role,
            'offline_allowed': is_student,
            'csrf_token': generate_csrf(),
        })
    return jsonify({
        'authenticated': False,
        'offline_allowed': False,
    })


@pwa_bp.route('/api/pwa/offline-manifest', methods=['GET'])
@login_required
def offline_manifest():
    """
    Strictly student-only offline pack manifest.
    Returns enrolled course pages, unlocked sections, quizzes, assignments, PDFs, images,
    and a rolling window of course videos (current module + next module) for Wi-Fi auto-caching.
    Never exposes quiz answer keys or any other user's data.
    """
    if current_user.role != 'student':
        return jsonify({
            'ok': False,
            'error': 'Offline caching is restricted to learner accounts only.'
        }), 403

    from app.models import Enrollment, Course, Module, Section, EnrollmentSection, Quiz, Assignment

    enrollments = Enrollment.query.filter_by(student_id=current_user.id).all()

    pages = [
        '/login?source=pwa',
        url_for('student.dashboard'),
        url_for('student.assignments'),
        url_for('student.calendar'),
        url_for('student.grades'),
        url_for('student.certificates'),
        url_for('student.course_progress'),
    ]
    assets = []
    videos = []

    if current_user.profile_image:
        av = _normalize_media_url(current_user.profile_image)
        if av:
            assets.append(av)

    active_course_count = 0
    unlocked_section_count = 0

    for enr in enrollments:
        if getattr(enr, 'is_blocked', False):
            continue
        course = Course.query.get(enr.course_id)
        if not course or course.status != 'approved':
            continue

        active_course_count += 1
        course_url = url_for('student.course_detail', course_id=course.id)
        pages.append(course_url)
        if getattr(course, 'slug', None):
            pages.append(url_for('student.course_detail', identifier=course.slug))

        if course.banner_image:
            b_url = _normalize_media_url(course.banner_image)
            if b_url:
                assets.append(b_url)

        completed_map = {
            es.section_id: bool(es.completed)
            for es in EnrollmentSection.query.filter_by(enrollment_id=enr.id).all()
        }

        modules = Module.query.filter_by(course_id=course.id).order_by(Module.order).all()
        ordered_sections = []
        module_sections = []
        for m in modules:
            secs = Section.query.filter_by(module_id=m.id).order_by(Section.order).all()
            if secs:
                module_sections.append(secs)
                ordered_sections.extend(secs)
        unassigned = Section.query.filter_by(course_id=course.id, module_id=None).order_by(Section.order).all()
        if unassigned:
            module_sections.append(unassigned)
            ordered_sections.extend(unassigned)

        # Determine active rolling module window (current incomplete module + next module) for Wi-Fi videos
        active_mod_idx = 0
        for idx, mod_secs in enumerate(module_sections):
            if any(not completed_map.get(s.id, False) for s in mod_secs):
                active_mod_idx = idx
                break
            active_mod_idx = idx
        rolling_video_section_ids = set()
        for idx in range(active_mod_idx, min(len(module_sections), active_mod_idx + 2)):
            for s in module_sections[idx]:
                rolling_video_section_ids.add(s.id)

        unlocked_so_far = True
        for i, sec in enumerate(ordered_sections):
            if i > 0:
                prev_sec = ordered_sections[i - 1]
                if not completed_map.get(prev_sec.id, False):
                    unlocked_so_far = False

            if not unlocked_so_far:
                continue

            unlocked_section_count += 1
            pages.append(url_for('student.get_section_content', section_id=sec.id))

            # Collect embedded <img> assets from section HTML content
            if sec.content:
                for img_src in IMG_SRC_RE.findall(sec.content):
                    if not img_src.startswith('data:'):
                        norm = _normalize_media_url(img_src)
                        if norm:
                            assets.append(norm)

            # Collect PDFs / images / rolling Wi-Fi videos
            if sec.media_file:
                m_url = _normalize_media_url(sec.media_file)
                if m_url:
                    low = m_url.lower().split('?')[0]
                    if _is_cacheable_direct_video(m_url):
                        if sec.id in rolling_video_section_ids:
                            videos.append(m_url)
                    elif low.endswith('.pdf'):
                        assets.append(url_for('student.view_pdf', section_id=sec.id))
                        assets.append(m_url)
                    elif any(low.endswith(ext) for ext in IMAGE_PDF_EXTS):
                        assets.append(m_url)

            if sec.video_url and sec.id in rolling_video_section_ids:
                v_url = _normalize_media_url(sec.video_url)
                if _is_cacheable_direct_video(v_url):
                    videos.append(v_url)

            # Collect unlocked quizzes (HTML form only — zero answer keys!)
            for qz in Quiz.query.filter_by(section_id=sec.id).all():
                pages.append(url_for('student.take_quiz', section_id=sec.id, quiz_id=qz.id))

            # Collect unlocked assignments
            for asg in Assignment.query.filter_by(section_id=sec.id).all():
                pages.append(url_for('student.submit_assignment', section_id=sec.id, assignment_id=asg.id))

    # Deduplicate while preserving order & bound counts sensibly
    def _dedupe(items, limit):
        seen = set()
        out = []
        for item in items:
            if item and item not in seen:
                seen.add(item)
                out.append(item)
                if len(out) >= limit:
                    break
        return out

    return jsonify({
        'ok': True,
        'user_id': current_user.id,
        'role': current_user.role,
        'course_count': active_course_count,
        'section_count': unlocked_section_count,
        'pages': _dedupe(pages, 120),
        'assets': _dedupe(assets, 150),
        'videos': _dedupe(videos, 12),
    })

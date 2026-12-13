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
from datetime import datetime
from uuid import uuid4
from flask import Blueprint, jsonify, make_response, render_template, request, send_from_directory, current_app, url_for
from flask_login import current_user, login_required
from flask_wtf.csrf import generate_csrf, validate_csrf
from werkzeug.utils import secure_filename
from app import csrf, db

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
    Never redirects and never caches so the offline client always gets fresh auth state + CSRF token.
    """
    if current_user and current_user.is_authenticated:
        is_student = current_user.role == 'student'
        payload = {
            'authenticated': True,
            'user_id': current_user.id,
            'role': current_user.role,
            'offline_allowed': is_student,
            'csrf_token': generate_csrf(),
        }
    else:
        payload = {
            'authenticated': False,
            'offline_allowed': False,
        }
    resp = make_response(jsonify(payload))
    resp.headers['Cache-Control'] = 'no-store, no-cache, must-revalidate, max-age=0'
    resp.headers['Pragma'] = 'no-cache'
    return resp


@pwa_bp.route('/api/pwa/sync-item', methods=['POST'])
@csrf.exempt
def sync_item():
    """
    Dedicated idempotent sync endpoint for queued offline learner work
    (section completions, quizzes, and assignments).
    Validates CSRF token cryptographically (without brittle Referer failures under Brave/PWA)
    and never fails due to sequential section locking when multiple items replay offline.
    """
    if not (current_user and current_user.is_authenticated):
        return jsonify({'ok': False, 'auth_required': True, 'error': 'Authentication required.'}), 401

    if current_user.role != 'student':
        return jsonify({'ok': False, 'error': 'Offline sync is restricted to student accounts.'}), 403

    token = request.headers.get('X-CSRFToken') or request.form.get('csrf_token') or ''
    try:
        validate_csrf(token)
    except Exception:
        return jsonify({'ok': False, 'csrf_invalid': True, 'error': 'CSRF token expired or invalid.'}), 400

    from app.models import (
        Enrollment, Section, EnrollmentSection,
        Quiz, QuizQuestion, QuizAttempt, QuizAnswer,
        Assignment, AssignmentSubmission
    )

    kind = (request.form.get('__pace_kind') or '').strip()
    target_url = (request.form.get('__pace_url') or '').strip()

    def _mark_section_and_course_done(enr, sec):
        es = EnrollmentSection.query.filter_by(enrollment_id=enr.id, section_id=sec.id).first()
        if not es:
            es = EnrollmentSection(
                enrollment_id=enr.id,
                section_id=sec.id,
                completed=True,
                completed_at=datetime.utcnow()
            )
            db.session.add(es)
        elif not es.completed:
            es.completed = True
            es.completed_at = datetime.utcnow()
        db.session.flush()
        all_secs = Section.query.filter_by(course_id=sec.course_id).all()
        all_es = EnrollmentSection.query.filter_by(enrollment_id=enr.id).all()
        if all_secs and len(all_es) >= len(all_secs) and all(item.completed for item in all_es):
            enr.completed = True
            if not enr.completed_at:
                enr.completed_at = datetime.utcnow()

    # 1. SECTION COMPLETION
    if kind == 'section_complete' or ('/mark-completed' in target_url) or (
        '/content' in target_url and kind not in ('quiz', 'assignment')
    ):
        sec_id = request.form.get('__pace_section_id', type=int)
        if not sec_id:
            m = re.search(r'/section/(\d+)', target_url)
            sec_id = int(m.group(1)) if m else None
        if not sec_id:
            return jsonify({'ok': False, 'permanent': True, 'error': 'Missing section ID.'}), 400

        section = db.session.get(Section, sec_id)
        if not section:
            return jsonify({'ok': False, 'permanent': True, 'error': 'Section not found.'}), 404

        enrollment = Enrollment.query.filter_by(student_id=current_user.id, course_id=section.course_id).first()
        if not enrollment or getattr(enrollment, 'is_blocked', False):
            return jsonify({'ok': False, 'permanent': True, 'error': 'Not enrolled in course.'}), 403

        _mark_section_and_course_done(enrollment, section)
        db.session.commit()
        return jsonify({'ok': True, 'kind': 'section_complete', 'section_id': section.id})

    # 2. QUIZ SUBMISSION
    if kind == 'quiz' or '/quiz/' in target_url:
        m = re.search(r'/section/(\d+)/quiz/(\d+)', target_url)
        sec_id = request.form.get('__pace_section_id', type=int) or (int(m.group(1)) if m else None)
        quiz_id = request.form.get('__pace_quiz_id', type=int) or (int(m.group(2)) if m else None)
        if not (sec_id and quiz_id):
            return jsonify({'ok': False, 'permanent': True, 'error': 'Missing quiz/section ID.'}), 400

        section = db.session.get(Section, sec_id)
        quiz = db.session.get(Quiz, quiz_id)
        if not section or not quiz or quiz.section_id != section.id:
            return jsonify({'ok': False, 'permanent': True, 'error': 'Quiz not found.'}), 404

        enrollment = Enrollment.query.filter_by(student_id=current_user.id, course_id=section.course_id).first()
        if not enrollment or getattr(enrollment, 'is_blocked', False):
            return jsonify({'ok': False, 'permanent': True, 'error': 'Not enrolled in course.'}), 403

        questions = QuizQuestion.query.filter_by(quiz_id=quiz.id).all()
        if not questions:
            return jsonify({'ok': True, 'kind': 'quiz', 'skipped': 'no_questions'})

        existing_attempts = QuizAttempt.query.filter_by(quiz_id=quiz.id, student_id=current_user.id).count()
        max_attempts = quiz.max_attempts if quiz.max_attempts else 3
        if existing_attempts >= max_attempts:
            _mark_section_and_course_done(enrollment, section)
            db.session.commit()
            return jsonify({'ok': True, 'kind': 'quiz', 'skipped': 'max_attempts'})

        score = 0
        total = len(questions)
        parsed_answers = []
        for q in questions:
            selected_vals = request.form.getlist(f'q{q.id}')
            user_norm = ','.join(sorted(set(v.strip().lower() for v in selected_vals if v and v.strip())))
            correct_norm = ','.join(sorted(set(v.strip().lower() for v in (q.correct_answer or '').split(',') if v and v.strip())))
            if user_norm and user_norm == correct_norm:
                score += 1
            parsed_answers.append((q.id, user_norm[:20] if user_norm else '-'))

        raw_time = request.form.get('time_taken', '0')
        try:
            time_taken_sec = max(0, int(float(raw_time)))
        except (ValueError, TypeError):
            time_taken_sec = 0

        attempt_pct = (score / total) * 100.0
        attempt = QuizAttempt(
            quiz_id=quiz.id,
            student_id=current_user.id,
            score=attempt_pct,
            time_taken=time_taken_sec,
            completed_at=datetime.utcnow()
        )
        db.session.add(attempt)
        db.session.flush()

        for q_id, sel_val in parsed_answers:
            db.session.add(QuizAnswer(
                attempt_id=attempt.id,
                question_id=q_id,
                selected_answer=sel_val
            ))

        _mark_section_and_course_done(enrollment, section)
        db.session.commit()
        return jsonify({'ok': True, 'kind': 'quiz', 'score': round(attempt_pct, 1), 'section_id': section.id})

    # 3. ASSIGNMENT SUBMISSION
    if kind == 'assignment' or '/assignment/' in target_url:
        m = re.search(r'/section/(\d+)/assignment/(\d+)', target_url)
        sec_id = request.form.get('__pace_section_id', type=int) or (int(m.group(1)) if m else None)
        asg_id = request.form.get('__pace_assignment_id', type=int) or (int(m.group(2)) if m else None)
        if not (sec_id and asg_id):
            return jsonify({'ok': False, 'permanent': True, 'error': 'Missing assignment/section ID.'}), 400

        section = db.session.get(Section, sec_id)
        assignment = db.session.get(Assignment, asg_id)
        if not section or not assignment or assignment.section_id != section.id:
            return jsonify({'ok': False, 'permanent': True, 'error': 'Assignment not found.'}), 404

        enrollment = Enrollment.query.filter_by(student_id=current_user.id, course_id=section.course_id).first()
        if not enrollment or getattr(enrollment, 'is_blocked', False):
            return jsonify({'ok': False, 'permanent': True, 'error': 'Not enrolled in course.'}), 403

        existing_subs = AssignmentSubmission.query.filter_by(
            assignment_id=assignment.id,
            student_id=current_user.id
        ).count()
        max_attempts = getattr(assignment, 'max_attempts', None) or 3
        if existing_subs >= max_attempts:
            _mark_section_and_course_done(enrollment, section)
            db.session.commit()
            return jsonify({'ok': True, 'kind': 'assignment', 'skipped': 'max_attempts'})

        file_path = None
        if 'file' in request.files and request.files['file'].filename:
            f_obj = request.files['file']
            ext = os.path.splitext(f_obj.filename)[1].lower().lstrip('.')
            allowed = current_app.config.get('ALLOWED_EXTENSIONS', set())
            if not allowed or ext in allowed:
                filename = secure_filename(f"{uuid4().hex}.{ext}" if ext else uuid4().hex)
                local_path = os.path.join(current_app.config['UPLOAD_FOLDER'], filename)
                f_obj.save(local_path)
                file_path = filename
                try:
                    with open(local_path, 'rb') as cf:
                        from app.utils.cloudinary_helper import upload_file_to_cloudinary
                        c_url = upload_file_to_cloudinary(cf, filename=f_obj.filename, folder="pace_assignments")
                        if c_url:
                            file_path = c_url
                except Exception:
                    pass

        new_attempt_number = existing_subs + 1
        if assignment.is_coding_assignment:
            code = (request.form.get('code_submission') or '').strip()
            if not code and not file_path:
                return jsonify({'ok': False, 'permanent': True, 'error': 'Empty code submission.'}), 400
            submission = AssignmentSubmission(
                assignment_id=assignment.id,
                student_id=current_user.id,
                attempt_number=new_attempt_number,
                submission_text=code if not file_path else 'Code File Upload',
                file_path=file_path,
                submission_type='code',
                code_submission=code if code else None,
                programming_language=assignment.programming_language
            )
        else:
            sub_text = (request.form.get('submission_text') or '').strip()
            if not sub_text and not file_path:
                return jsonify({'ok': False, 'permanent': True, 'error': 'Empty assignment submission.'}), 400
            submission = AssignmentSubmission(
                assignment_id=assignment.id,
                student_id=current_user.id,
                attempt_number=new_attempt_number,
                submission_text=sub_text if sub_text else (file_path.split('/')[-1] if file_path else 'File Submission'),
                file_path=file_path,
                submission_type='file' if file_path else 'text'
            )

        db.session.add(submission)
        _mark_section_and_course_done(enrollment, section)
        db.session.flush()
        try:
            from app.routes.colleague_zero import auto_grade_pace_submission_with_colleague_zero
            auto_grade_pace_submission_with_colleague_zero(submission, assignment, current_user)
        except Exception:
            pass
        db.session.commit()
        return jsonify({'ok': True, 'kind': 'assignment', 'grade': submission.grade, 'section_id': section.id})

    return jsonify({'ok': False, 'permanent': True, 'error': 'Unknown offline sync item kind.'}), 400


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

        # Cache ALL sections in the enrolled course so learners can complete lessons offline and advance seamlessly!
        for sec in ordered_sections:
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
        'pages': _dedupe(pages, 260),
        'assets': _dedupe(assets, 220),
        'videos': _dedupe(videos, 12),
    })

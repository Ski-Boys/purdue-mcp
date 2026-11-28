import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SPAN_KIND_INTERNAL, withSpan } from "./lib/telemetry.js";
import { registerDining } from "./sources/dining.js";
import { registerCourses } from "./sources/courses.js";
import { registerExamTools } from "./sources/exams.js";
import { registerEvents } from "./sources/events.js";
import { registerBoilerLink } from "./sources/boilerlink.js";
import { registerHuddle } from "./sources/huddle.js";
import { registerWeather } from "./sources/weather.js";
import { registerRecreation } from "./sources/recreation.js";
import { registerLibraries } from "./sources/libraries.js";
import { registerAthletics } from "./sources/athletics.js";
import { registerNews } from "./sources/news.js";
import { registerTransit } from "./sources/transit.js";
import { registerBanner } from "./sources/banner.js";
import { registerCommunity } from "./sources/community.js";
import { registerSyllabus } from "./sources/syllabus.js";
import { registerCourseInsights } from "./sources/course-insights.js";
import { registerItStatus } from "./sources/itstatus.js";
import { registerSpaces } from "./sources/spaces.js";
import { registerGrades } from "./sources/grades.js";
import { registerCampus } from "./sources/campus.js";
import { registerUnitime } from "./sources/unitime.js";
import { registerStudentProfile } from "./sources/student-profile.js";
import { registerSchedulePlanner } from "./sources/schedule-planner.js";
import { registerUnitimeWrite } from "./sources/unitime-write.js";
import { registerBoilerClasses } from "./sources/boilerclasses.js";
import { registerRateMyProfessors } from "./sources/ratemyprofessors.js";

const DEFAULT_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export const INSTRUCTIONS = [
  "Purdue University (West Lafayette) campus, academic, transit, operations, and student data in one place.",
  "",
  "Dining: dining_locations, dining_nearby, dining_menu, dining_find_item, dining_item_nutrition, dining_line_length.",
  "  dining_nearby answers 'I am at X, where should I eat' -- nearest first, with walk time and whether it takes a swipe or dining dollars.",
  "Academics (catalog, grades & professor reviews): list_terms, list_subjects, search_courses, course_sections,",
  "  find_building, academic_calendar, course_grades (BoilerGrades historical GPA, %A, and %DFW),",
  "  boilerclasses_search, boilerclasses_course (GenEds, GPA filters, semantic search),",
  "  rmp_search_professors, rmp_professor_reviews (RateMyProfessors ratings, difficulty, tags & comments).",
  "Exams (Registrar-published schedule): course_exams, upcoming_exams, exam_schedule_status.",
  "  Evening exams are the mid-semester ones held outside class time; finals are the",
  "  end-of-term block. upcoming_exams(courses) answers 'what should I study now'.",
  "Registration & Personal Banner 9 (LIVE seats + strictly read-only personal data, Entra SSO authenticated):",
  "  course_availability, section_details, banner_terms, my_schedule, my_registration_status, my_student_profile.",
  "UniTime Scheduling & Guarded Two-Phase Registration (Entra SSO authenticated, zero standalone drops):",
  "  Read-only: unitime_sessions, my_course_requests, my_advisor_recommendations, my_unitime_schedule, my_unitime_preferences, plan_schedule.",
  "  Two-phase writes (requires PURDUE_MCP_ALLOW_WRITES=true and single-use confirm_token from preview_*):",
  "  preview_course_requests -> apply_course_requests, preview_schedule_change -> apply_schedule_change (add_course or atomic swap_section only).",
  "Syllabi (Simple Syllabus & Course Insights archive, strictly read-only): course_syllabus, course_insights_search, course_insights_read.",
  "Campus life: search_events (official university calendar), purdue_news.",
  "Huddle (student-posted flyers -- callouts, free food, tryouts the calendars miss): huddle_events.",
  "BoilerLink (student orgs and their events): search_student_orgs, student_org_profile,",
  "  search_club_events, club_event_details, boilerlink_categories.",
  "  The two searches read a local index of every org and upcoming event, so they match",
  "  on meaning-ish keywords and survive typos -- ask them what someone is into.",
  "  search_student_orgs(include_links) returns email/website/Instagram; student_org_profile",
  "  has those plus the org's next events. Call boilerlink_categories for exact category names.",
  "Facilities & Spaces: recwell_occupancy (live gym headcounts), space_occupancy (Waitz live library/dining crowding),",
  "  library_hours, library_events (workshops & seat counts), union_building_hours (PMU, STEW, KRACH, Surplus Store).",
  "Campus Operations & IT: campus_closures (construction & winter weather), campus_parking (lots, meters, ADA, rules),",
  "  campus_accessibility (accessible entrances & ADA spaces), campus_emergency_status,",
  "  it_service_status (Purdue IT services + RCAC HPC outages/maintenance).",
  "Athletics: athletics_sports, athletics_schedule, athletics_upcoming, athletics_roster.",
  "Getting around: bus_routes, bus_stops, bus_next_departures (CityBus MyRide real-time ETAs with GTFS fallback),",
  "  bus_live_vehicles (live GPS positions & passenger occupancy), bus_service_alerts.",
  "Student voice (unofficial): reddit_purdue, purdue_exponent.",
  "  Note: upstream community RSS feeds can occasionally rate-limit/block unauthenticated requests or lag behind.",
  "Environment: campus_weather (NWS conditions/forecast/alerts + Open-Meteo US AQI/PM2.5/UV),",
  "  airport_weather (Purdue Airport KLAF METAR & TAF).",
  "",
  "Public tools need no login. Banner 9 and Simple Syllabus tools use Purdue Microsoft Entra SSO",
  "(configure via `purdue-mcp-auth` or `PURDUE_ENTRA_*`) and are strictly read-only. Brightspace LMS",
  "data is out of scope. Dates default to the current day in the campus timezone (America/Indiana/Indianapolis).",
].join("\n");

/** One fully-registered server. Callers own the transport. */
export function createServer(): McpServer {
  const server = new McpServer(
    { name: "purdue-mcp", version: "0.13.0" },
    { instructions: INSTRUCTIONS },
  );

  // Default tools to read-only MCP ToolAnnotations while allowing guarded write tools
  // (e.g. apply_course_requests / apply_schedule_change) to explicitly mark readOnlyHint: false.
  const baseRegisterTool = server.registerTool.bind(server);
  server.registerTool = ((name, config, cb) =>
    baseRegisterTool(
      name,
      {
        ...config,
        annotations: {
          ...DEFAULT_TOOL_ANNOTATIONS,
          ...config.annotations,
        },
      },
      (async (args: unknown, extra: unknown) =>
        withSpan(
          "mcp.tool",
          {
            kind: SPAN_KIND_INTERNAL,
            attributes: {
              "mcp.tool.name": name,
              "mcp.tool.read_only": config.annotations?.readOnlyHint ?? true,
            },
          },
          async (span) => {
            const res = await (cb as (a: unknown, e: unknown) => Promise<{ isError?: boolean }>)(args, extra);
            if (res && typeof res === "object" && "isError" in res) {
              span.setAttribute("mcp.tool.is_error", Boolean(res.isError));
              if (res.isError) span.setError("tool returned isError");
            }
            return res;
          },
        )) as typeof cb,
    )) as typeof server.registerTool;

  registerDining(server);
  registerCourses(server);
  registerExamTools(server);
  registerEvents(server);
  registerBoilerLink(server);
  registerHuddle(server);
  registerWeather(server);
  registerRecreation(server);
  registerLibraries(server);
  registerAthletics(server);
  registerNews(server);
  registerTransit(server);
  registerBanner(server);
  registerCommunity(server);
  registerSyllabus(server);
  registerCourseInsights(server);
  registerItStatus(server);
  registerSpaces(server);
  registerGrades(server);
  registerCampus(server);
  registerUnitime(server);
  registerStudentProfile(server);
  registerSchedulePlanner(server);
  registerUnitimeWrite(server);
  registerBoilerClasses(server);
  registerRateMyProfessors(server);

  return server;
}

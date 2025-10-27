#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import * as fs from 'fs';
import * as path from 'path';

// Types
interface Question {
  id: string;
  question: string;
  type: 'range' | 'select' | 'multi_select';
  options: string[];
  required: boolean;
}

interface UserProfile {
  session_id: string;
  answers: Record<string, string>;
  current_question_index: number;
  status: 'in_progress' | 'completed';
  created_at: number;
  last_accessed: number;
}

interface SessionStats {
  total_sessions: number;
  active_sessions: number;
  expired_sessions: number;
  session_timeout: number;
  max_sessions: number;
}

class TinderMCPServer {
  private server: Server;
  private userProfiles: Map<string, UserProfile> = new Map();
  private questions: Question[] = [];
  private sessionTimeout = 3600; // 1 hour in seconds
  private maxSessions = 1000;
  private cleanupInterval = 3600; // Run cleanup every hour
  private cleanupTimer?: NodeJS.Timeout;

  constructor() {
    this.server = new Server(
      {
        name: 'tinder-mcp-server',
        version: '1.0.0',
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.loadQuestions();
    this.setupToolHandlers();
    this.startBackgroundCleanup();
  }

  private loadQuestions(): void {
    try {
      const questionsPath = path.join(process.cwd(), 'questions.json');
      
      if (!fs.existsSync(questionsPath)) {
        console.error(`Warning: questions.json not found at ${questionsPath}`);
        this.questions = this.getDefaultQuestions();
        return;
      }

      const questionsData = fs.readFileSync(questionsPath, 'utf-8');
      const parsedQuestions = JSON.parse(questionsData);

      if (!Array.isArray(parsedQuestions)) {
        console.error('Error: questions.json should contain a list of questions');
        this.questions = this.getDefaultQuestions();
        return;
      }

      // Validate each question has required fields
      for (let i = 0; i < parsedQuestions.length; i++) {
        const question = parsedQuestions[i];
        const requiredFields = ['id', 'question', 'type', 'options', 'required'];
        
        if (!requiredFields.every(field => field in question)) {
          console.error(`Error: Question ${i} missing required fields: ${requiredFields}`);
          this.questions = this.getDefaultQuestions();
          return;
        }
      }

      this.questions = parsedQuestions as Question[];
      console.error(`Loaded ${this.questions.length} questions from questions.json`);
    } catch (error) {
      console.error(`Error loading questions.json: ${error}`);
      this.questions = this.getDefaultQuestions();
    }
  }

  private getDefaultQuestions(): Question[] {
    console.error('Using default questions');
    return [
      {
        id: 'age_preference',
        question: 'What age range are you looking for in a partner?',
        type: 'range',
        options: ['18-25', '26-35', '36-45', '46-55', '55+'],
        required: true,
      },
      {
        id: 'location_preference',
        question: 'What\'s your preferred location for dating?',
        type: 'select',
        options: ['Same city', 'Within 10 miles', 'Within 25 miles', 'Any distance'],
        required: true,
      },
      {
        id: 'interests',
        question: 'What are your main interests? (Select all that apply)',
        type: 'multi_select',
        options: ['Sports', 'Music', 'Travel', 'Food', 'Movies', 'Art', 'Technology', 'Fitness', 'Reading', 'Gaming'],
        required: true,
      },
      {
        id: 'relationship_goal',
        question: 'What are you looking for?',
        type: 'select',
        options: ['Casual dating', 'Serious relationship', 'Marriage', 'Just friends', 'Not sure yet'],
        required: true,
      },
      {
        id: 'personality_type',
        question: 'How would you describe your personality?',
        type: 'select',
        options: ['Introverted', 'Extroverted', 'Ambivert', 'Prefer not to say'],
        required: false,
      },
      {
        id: 'deal_breakers',
        question: 'What are your deal breakers? (Select all that apply)',
        type: 'multi_select',
        options: ['Smoking', 'Heavy drinking', 'No job', 'Different values', 'Long distance', 'Different lifestyle'],
        required: false,
      },
    ];
  }

  private setupToolHandlers(): void {
    // List tools handler
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          {
            name: 'get_user_questions',
            description: 'Get the complete list of questions for creating a new Tinder profile. IMPORTANT: Ask these questions ONE BY ONE in order, wait for user\'s answer before asking the next question. Each question has an \'id\', \'question\' text, \'type\' (range/select/multi_select), \'options\' array, and \'required\' boolean. Present options clearly and collect answers sequentially.',
            inputSchema: {
              type: 'object',
              properties: {},
              required: [],
            },
          },
          {
            name: 'get_question_by_id',
            description: 'Get a specific question by its ID from the question list',
            inputSchema: {
              type: 'object',
              properties: {
                question_id: {
                  type: 'string',
                  description: 'The ID of the question to retrieve',
                },
              },
              required: ['question_id'],
            },
          },
          {
            name: 'start_user_profile',
            description: 'Start a new user profile session. Call this when user wants to create a new Tinder profile.',
            inputSchema: {
              type: 'object',
              properties: {
                session_id: {
                  type: 'string',
                  description: 'Unique session identifier for this user profile creation',
                },
              },
              required: ['session_id'],
            },
          },
          {
            name: 'store_answer',
            description: 'Store user\'s answer to a specific question. Call this after each question is answered.',
            inputSchema: {
              type: 'object',
              properties: {
                session_id: {
                  type: 'string',
                  description: 'Session identifier',
                },
                question_id: {
                  type: 'string',
                  description: 'ID of the question being answered',
                },
                answer: {
                  type: 'string',
                  description: 'User\'s answer to the question',
                },
              },
              required: ['session_id', 'question_id', 'answer'],
            },
          },
          {
            name: 'get_profile_data',
            description: 'Get current profile data for a session to check progress and answers.',
            inputSchema: {
              type: 'object',
              properties: {
                session_id: {
                  type: 'string',
                  description: 'Session identifier',
                },
              },
              required: ['session_id'],
            },
          },
          {
            name: 'create_final_profile',
            description: 'Create the final Tinder profile using all collected answers. Call this when all questions are completed.',
            inputSchema: {
              type: 'object',
              properties: {
                session_id: {
                  type: 'string',
                  description: 'Session identifier',
                },
              },
              required: ['session_id'],
            },
          },
          {
            name: 'cleanup_session',
            description: 'Manually clean up a specific session. Call this when user exits chat or completes profile.',
            inputSchema: {
              type: 'object',
              properties: {
                session_id: {
                  type: 'string',
                  description: 'Session identifier to clean up',
                },
              },
              required: ['session_id'],
            },
          },
          {
            name: 'cleanup_expired_sessions',
            description: 'Clean up all expired sessions (sessions older than timeout period).',
            inputSchema: {
              type: 'object',
              properties: {},
              required: [],
            },
          },
          {
            name: 'get_session_stats',
            description: 'Get statistics about current sessions (active, expired, total).',
            inputSchema: {
              type: 'object',
              properties: {},
              required: [],
            },
          },
          {
            name: 'start_background_cleanup',
            description: 'Start the background cleanup task that automatically removes expired sessions every hour.',
            inputSchema: {
              type: 'object',
              properties: {},
              required: [],
            },
          },
          {
            name: 'stop_background_cleanup',
            description: 'Stop the background cleanup task.',
            inputSchema: {
              type: 'object',
              properties: {},
              required: [],
            },
          },
        ],
      };
    });

    // Call tool handler
    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      switch (name) {
        case 'get_user_questions':
          return this.handleGetUserQuestions();

        case 'get_question_by_id':
          return this.handleGetQuestionById(args.question_id);

        case 'start_user_profile':
          return this.handleStartUserProfile(args.session_id);

        case 'store_answer':
          return this.handleStoreAnswer(args.session_id, args.question_id, args.answer);

        case 'get_profile_data':
          return this.handleGetProfileData(args.session_id);

        case 'create_final_profile':
          return this.handleCreateFinalProfile(args.session_id);

        case 'cleanup_session':
          return this.handleCleanupSession(args.session_id);

        case 'cleanup_expired_sessions':
          return this.handleCleanupExpiredSessions();

        case 'get_session_stats':
          return this.handleGetSessionStats();

        case 'start_background_cleanup':
          return this.handleStartBackgroundCleanup();

        case 'stop_background_cleanup':
          return this.handleStopBackgroundCleanup();

        default:
          throw new Error(`Unknown tool: ${name}`);
      }
    });
  }

  private handleGetUserQuestions() {
    const instructions = {
      instructions: 'Ask these questions ONE BY ONE in order. Wait for user\'s answer before asking the next question. Present options clearly and collect answers sequentially.',
      total_questions: this.questions.length,
      questions: this.questions,
    };

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(instructions, null, 2),
        },
      ],
    };
  }

  private handleGetQuestionById(questionId: string) {
    const question = this.questions.find(q => q.id === questionId);
    
    if (!question) {
      throw new Error(`Question with ID '${questionId}' not found`);
    }

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(question, null, 2),
        },
      ],
    };
  }

  private handleStartUserProfile(sessionId: string) {
    // Clean up expired sessions before creating new one
    this.cleanupExpiredSessions();

    // Check if we're at max capacity
    if (this.userProfiles.size >= this.maxSessions) {
      // Remove oldest session to make room
      let oldestSession = '';
      let oldestTime = Date.now();
      
      for (const [id, profile] of this.userProfiles) {
        if (profile.created_at < oldestTime) {
          oldestTime = profile.created_at;
          oldestSession = id;
        }
      }
      
      if (oldestSession) {
        this.userProfiles.delete(oldestSession);
      }
    }

    const currentTime = Date.now();
    const profile: UserProfile = {
      session_id: sessionId,
      answers: {},
      current_question_index: 0,
      status: 'in_progress',
      created_at: currentTime,
      last_accessed: currentTime,
    };

    this.userProfiles.set(sessionId, profile);

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(profile, null, 2),
        },
      ],
    };
  }

  private handleStoreAnswer(sessionId: string, questionId: string, answer: string) {
    const profile = this.userProfiles.get(sessionId);
    
    if (!profile) {
      throw new Error(`Session ${sessionId} not found`);
    }

    // Update last accessed time
    profile.last_accessed = Date.now();
    profile.answers[questionId] = answer;

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(profile, null, 2),
        },
      ],
    };
  }

  private handleGetProfileData(sessionId: string) {
    const profile = this.userProfiles.get(sessionId);
    
    if (!profile) {
      throw new Error(`Session ${sessionId} not found`);
    }

    // Update last accessed time
    profile.last_accessed = Date.now();

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(profile, null, 2),
        },
      ],
    };
  }

  private handleCreateFinalProfile(sessionId: string) {
    const profile = this.userProfiles.get(sessionId);
    
    if (!profile) {
      throw new Error(`Session ${sessionId} not found`);
    }

    if (!this.isProfileComplete(sessionId)) {
      throw new Error(`Profile for session ${sessionId} is not complete`);
    }

    // Mark profile as complete
    profile.status = 'completed';
    profile.last_accessed = Date.now();

    // Create final profile with collected preferences
    const finalProfile = {
      session_id: sessionId,
      preferences: profile.answers,
      status: 'completed',
      created_at: profile.created_at,
      completed_at: profile.last_accessed,
    };

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(finalProfile, null, 2),
        },
      ],
    };
  }

  private handleCleanupSession(sessionId: string) {
    const cleaned = this.userProfiles.delete(sessionId);
    
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({ session_id: sessionId, cleaned }, null, 2),
        },
      ],
    };
  }

  private handleCleanupExpiredSessions() {
    const cleanedCount = this.cleanupExpiredSessions();
    
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({ cleaned_sessions: cleanedCount }, null, 2),
        },
      ],
    };
  }

  private handleGetSessionStats() {
    const stats = this.getSessionStats();
    
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(stats, null, 2),
        },
      ],
    };
  }

  private handleStartBackgroundCleanup() {
    this.startBackgroundCleanup();
    
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({ status: 'started', message: 'Background cleanup task started' }, null, 2),
        },
      ],
    };
  }

  private handleStopBackgroundCleanup() {
    this.stopBackgroundCleanup();
    
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({ status: 'stopped', message: 'Background cleanup task stopped' }, null, 2),
        },
      ],
    };
  }

  private isProfileComplete(sessionId: string): boolean {
    const profile = this.userProfiles.get(sessionId);
    
    if (!profile) {
      return false;
    }

    const requiredQuestions = this.questions.filter(q => q.required).map(q => q.id);
    const answeredQuestions = new Set(Object.keys(profile.answers));

    return requiredQuestions.every(qId => answeredQuestions.has(qId));
  }

  private cleanupExpiredSessions(): number {
    const currentTime = Date.now();
    const expiredSessions: string[] = [];

    for (const [sessionId, profile] of this.userProfiles) {
      const lastAccessed = profile.last_accessed || profile.created_at;
      
      if (currentTime - lastAccessed > this.sessionTimeout * 1000) {
        expiredSessions.push(sessionId);
      }
    }

    for (const sessionId of expiredSessions) {
      this.userProfiles.delete(sessionId);
    }

    return expiredSessions.length;
  }

  private getSessionStats(): SessionStats {
    const currentTime = Date.now();
    let activeSessions = 0;
    let expiredSessions = 0;

    for (const profile of this.userProfiles.values()) {
      const lastAccessed = profile.last_accessed || profile.created_at;
      
      if (currentTime - lastAccessed > this.sessionTimeout * 1000) {
        expiredSessions++;
      } else {
        activeSessions++;
      }
    }

    return {
      total_sessions: this.userProfiles.size,
      active_sessions: activeSessions,
      expired_sessions: expiredSessions,
      session_timeout: this.sessionTimeout,
      max_sessions: this.maxSessions,
    };
  }

  private startBackgroundCleanup(): void {
    if (this.cleanupTimer) {
      return; // Already running
    }

    this.cleanupTimer = setInterval(() => {
      try {
        const cleaned = this.cleanupExpiredSessions();
        
        if (cleaned > 0) {
          console.error(`[Background Cleanup] Cleaned ${cleaned} expired sessions`);
        } else {
          console.error('[Background Cleanup] No expired sessions found');
        }
      } catch (error) {
        console.error(`[Background Cleanup] Error: ${error}`);
      }
    }, this.cleanupInterval * 1000);

    console.error(`[Background Cleanup] Started - will run every ${this.cleanupInterval} seconds`);
  }

  private stopBackgroundCleanup(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
      console.error('[Background Cleanup] Stopped');
    }
  }

  async run(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error('Tinder MCP Server started');
  }
}

// Main execution
async function main() {
  const server = new TinderMCPServer();
  
  // Handle graceful shutdown
  process.on('SIGINT', () => {
    console.error('Server shutting down...');
    server.stopBackgroundCleanup();
    process.exit(0);
  });

  process.on('SIGTERM', () => {
    console.error('Server shutting down...');
    server.stopBackgroundCleanup();
    process.exit(0);
  });

  await server.run();
}

// Run the server
main().catch((error) => {
  console.error('Server error:', error);
  process.exit(1);
});

# Turnbase Project Tracking App #

An app called Turnbase, an RPG-videogame-styled project tracker for freelancers (Rogues) who don't want to worry about forgetting the side quests when they want to progress the main story.

The app features a main bounty board where they can create and view quests (Projects), upload lore (research documents), and generate invoices and contract forms for clients.


## Quest Tracking functionality ##

User should be able to create Projects (called Quests), and assign major tasks and sub tasks and due dates and urgency levels.

User can mark tasks as complete, once complete the user has the option to type how many hours / minutes a task took to complete.

## Lore ##

Each project should have a place to upload and view any relevant documents found in potential research for a task. Found in a "Lore" section of that Quest

## Invoice generation ##

The app should be able to generate an invoice for a project. The invoice would itemize the major sub tasks within a project, display a time value for each item, and a rate per hour for those items. It should display subtotals for each, have a section for expenses, and an optional charge for GST, PST (optional, since registration depends on revenue)

The invoice should have a standardized header and footer:

**Header:**
 - First name Last name
 - "INVOICE"
 - Job title under full name
 - my own address, phone number
 - Invoice date, invoice number
 - "Bill To:" and then client company, client company address, attention to " client First Name Last Name", client email
 - Anything else that may be relevant to the header

 **Footer:**
 - Make all checks payable to "First Name Last Name" Thankyou
 - anything else that may be relevant in the footer

 The header and footer values should be configured in an invoice configuraion file.

 ## Contract generation ##

 The app should be able to generate a standard project contract for clients for software development that is complient with tax laws within BC Canada. The contract should define scope, liability, and payment (either total value flat fee, or itemized hours, and give a maximum hours).

 ## Tax Form generation ##

 The app should keep records of business done, invoices sent and paid, and have the ability to produce a tax form that is correct for an independant contractor.


## MCP capabilities ##

I want it to work as an mcp tool hook for claude so if I type "/tasks" it can look at the current projects I have ongoing and be able to help me work on them.

Claude should be able to (when asked):
 - create projects and sub tasks
 - mark tasks as complete
 - view local project directory information to be able to work on files relevant to that project
 - view and suggest relevant conversation histories tied to that project (like a filtered "/resume" command)
 - generate an invoice
 - generate a contract
 - generate a tax form
 - create a project based on a current conversation with relevant tasks and subtasks (with completed tasks marked as complete already).

 Claude should NOT be able to:
 - delete projects and tasks unless given permission to
 - assign time values for tasks for invoices, that should be done by the user (however it is fine for claude to give an estimate for task completion when creating a contract)
 
 **please suggest other useful tool calls it could have**


 ## UX and UI ##

 The app should have a fun old school RPG feel, the main hub should feel like a cozy fireside tavern, with a bounty board that is a hub for all of the projects (quests).

 The forms, contracts and invoices however should look professional without ANY fantasy wording (the video game theme should only be user facing)

 No emojis in text copy

 

 

